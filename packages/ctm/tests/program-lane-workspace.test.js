'use strict';

// @test-inputs: ../lib/program/lane-workspace.js ../lib/program/lane-marker.js ../lib/program/lane-create.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/api/programs.js ../lib/api/programs/parts/02-handle-post.js

// The lane
// FOLDER — classified, recorded and prepared, and then used end to end through the REAL `createLane`.
//
// Tier: unit, but over the REAL filesystem and REAL git: the bug this change removes was in what git
// does (`git worktree add … HEAD` exits 128 on an unborn HEAD; a bare folder is no checkout at all), so
// these cases build real temp folders and real repositories and read git's own answers. Only the
// worktree creator, the marker writer, the launch, the clock and (for the door cases) the HTTP plumbing
// are spies.
//
// The cases at the bottom run `createLane` itself; they live here rather than in
// tests/program-lane-create.test.js because that file is already at 1481 of its 1500-line cap
// (lint/file-size.config.json) — the fixture world they need is 40 lines, the cases 300.
//
// Fixture ids are invented; no home
// path and no machine name appears here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const gitUtils = require('../git-utils');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const {
  classifyLaneWorkspace, freshLaneFolderPath, prepareLaneWorkspace,
} = require('../lib/program/lane-workspace');
const { ProgramError } = require('../lib/program/staffing');

const AT = '2026-11-16T00:00:00.000Z';
const PROGRAM = 'prg_00000000000000a1';
const TICKET = 'lane_00000000000000a1';
const SESSION = 'abcdef01-0000-4000-8000-000000000001';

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

/** Real `git`, real temp folder, identity passed with `-c` (never a config file, never the global one). */
async function runGit(cwd, args) {
  return gitUtils.git(cwd, args, undefined, { env: sanitizedGitEnv() });
}

/** A real repository with one commit on `main`. */
async function initWithCommit(dir) {
  await runGit(dir, ['init', '-q', '--initial-branch=main']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# base\n');
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['-c', 'user.email=ctm@test', '-c', 'user.name=CTM Test', 'commit', '-q', '-m', 'init']);
  return dir;
}

/** The refusal a promise rejected with, asserted on its typed code (and its extras). */
async function refusalOf(promise, code, extra = {}) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    for (const [key, value] of Object.entries(extra)) assert.equal(error[key], value, `${key} on the ${code} refusal`);
    return true;
  });
}

// --- The two shapes that launch ---------------------------------------------------------------

test('a folder outside every checkout is a folder lane, at the path it was given', async () => {
  const folder = mkTemp('ctm-lane-plain-');
  const classified = await classifyLaneWorkspace(folder, { refuse });
  assert.deepEqual(classified, { kind: 'folder', path: folder });
  // Nothing was created in it: the classification is a read.
  assert.deepEqual(fs.readdirSync(folder), []);
});

test('a git top level with one commit is a git lane', async () => {
  const repo = mkTemp('ctm-lane-repo-');
  await initWithCommit(repo);
  const classified = await classifyLaneWorkspace(repo, { refuse });
  assert.equal(classified.kind, 'git');
  assert.equal(classified.path, fs.realpathSync(repo));
});

test('a symlinked repo root classifies as git (realpath compared) and keeps the path the EM named', async () => {
  const repo = await initWithCommit(mkTemp('ctm-lane-repo-'));
  const link = path.join(mkTemp('ctm-lane-link-'), 'linked');
  fs.symlinkSync(repo, link, 'dir');
  const classified = await classifyLaneWorkspace(link, { refuse });
  assert.deepEqual(classified, { kind: 'git', path: link }, 'placement matches the raw repo_root, so the named path is kept');
});

test('an empty (or omitted) repo_root is `fresh` — the caller assigns the CTM-owned folder', async () => {
  for (const dir of ['', '   ', undefined, null]) {
    assert.deepEqual(await classifyLaneWorkspace(dir, { refuse }), { kind: 'fresh' });
  }
});

// --- The ambiguous shapes are typed refusals, before any write ---------------------------------

test('a subfolder of a checkout is refused repo_root_not_toplevel, and the refusal names the top level', async () => {
  const repo = await initWithCommit(mkTemp('ctm-lane-repo-'));
  const sub = path.join(repo, 'lib', 'program');
  fs.mkdirSync(sub, { recursive: true });
  await assert.rejects(classifyLaneWorkspace(sub, { refuse }), (error) => {
    assert.equal(error.code, 'repo_root_not_toplevel');
    assert.equal(error.field, 'repo_root');
    assert.equal(error.toplevel, fs.realpathSync(repo));
    assert.match(error.message, /is inside the git checkout/);
    return true;
  });
});

test('a repository with no commits is refused repo_has_no_commits, and no .claude/worktrees is left behind', async () => {
  const folder = mkTemp('ctm-lane-unborn-');
  await runGit(folder, ['init', '-q', '--initial-branch=main']); // unborn HEAD: exactly the failing shape
  await refusalOf(classifyLaneWorkspace(folder, { refuse }), 'repo_has_no_commits', { field: 'repo_root' });
  assert.equal(fs.existsSync(path.join(folder, '.claude')), false, 'the classifier creates nothing');
  assert.deepEqual(fs.readdirSync(folder), ['.git'], 'and the EM is not left with a worktrees directory');
});

test('a path that does not exist is refused invalid_request, and a FILE is not a folder either', async () => {
  const missing = path.join(mkTemp('ctm-lane-missing-'), 'nope');
  await refusalOf(classifyLaneWorkspace(missing, { refuse }), 'invalid_request', { field: 'repo_root' });
  const file = path.join(mkTemp('ctm-lane-file-'), 'a-file');
  fs.writeFileSync(file, 'x');
  await refusalOf(classifyLaneWorkspace(file, { refuse }), 'invalid_request', { field: 'repo_root' });
});

test('the injected deps are the only I/O: a git dep that cannot answer is `folder`, never an exception', async () => {
  const classified = await classifyLaneWorkspace('/anywhere', {
    refuse,
    stat: async () => ({ isDirectory: () => true }),
    realpath: async (target) => target,
    git: async () => ({ ok: false, stdout: '' }),
  });
  assert.deepEqual(classified, { kind: 'folder', path: '/anywhere' });
});

// --- The CTM-owned folder, and step 8's folder branch ------------------------------------------

test('freshLaneFolderPath is <root>/<program>/<slug>-<hex>, and it does no I/O', () => {
  assert.equal(
    freshLaneFolderPath({ root: '/data/program-lanes', programId: PROGRAM, slug: 'doc-review', randomHex: 'a1b2c3' }),
    path.join('/data/program-lanes', PROGRAM, 'doc-review-a1b2c3'),
  );
});

test('prepareLaneWorkspace creates a fresh CTM-owned folder mode 0700 and never asks for a worktree', async () => {
  const root = mkTemp('ctm-lane-owner-');
  const folder = freshLaneFolderPath({ root, programId: PROGRAM, slug: 'doc-review', randomHex: 'a1b2c3' });
  const calls = { worktrees: [], marker: [] };
  const result = await prepareLaneWorkspace({
    workspace: { kind: 'folder', path: folder, fresh: true },
    repoRoot: '', branch: 'doc-review-a1b2c3', programId: PROGRAM, ticketId: TICKET,
    placement: { chosen: '' },
    // A folder lane writes NO placement update: step 6 already recorded the folder.
    mutate: async () => { throw new Error('a folder lane must not rewrite the placement row'); },
    now: () => new Date(AT),
    deps: {
      createWorktree: async (request) => { calls.worktrees.push(request); return { path: '/never' }; },
      writeLaneMarker: async (request) => { calls.marker.push(request); return { path: '/never' }; },
    },
    endLaneAfterFailure: async () => { throw new Error('a folder lane cannot fail on a worktree'); },
    refuse,
  });
  assert.equal(result.cwd, folder);
  assert.deepEqual(result.workspace, { kind: 'folder', path: folder, branch: null });
  assert.deepEqual(calls.worktrees, [], 'no git was asked for anything');
  assert.deepEqual(calls.marker, [], 'and nothing was marked');
  const stat = fs.statSync(folder);
  assert.equal(stat.isDirectory(), true);
  assert.equal(stat.mode & 0o777, 0o700, 'the CTM-owned folder is owner-only');
});

test('a folder lane the EM named is used as it is — nothing is created', async () => {
  const folder = mkTemp('ctm-lane-named-');
  const result = await prepareLaneWorkspace({
    workspace: { kind: 'folder', path: folder }, repoRoot: '', branch: 'b', programId: PROGRAM, ticketId: TICKET,
    mutate: async () => { throw new Error('no write'); },
    now: () => new Date(AT), deps: {}, endLaneAfterFailure: async () => {}, refuse,
  });
  assert.deepEqual(result, { cwd: folder, workspace: { kind: 'folder', path: folder, branch: null } });
  assert.deepEqual(fs.readdirSync(folder), [], 'the folder the EM named is untouched');
});

// --- step 8, git: unchanged, and recorded -----------------------------------------------------

test('git: prepareLaneWorkspace takes the worktree cwd and records the workspace once, AFTER the worktree and BEFORE the marker', async () => {
  const worktreePath = '/repo/prog/.claude/worktrees/lane-alpha-0a1b2c';
  const ops = [];
  const result = await prepareLaneWorkspace({
    workspace: { kind: 'git', path: '/repo/prog' },
    repoRoot: '/repo/prog',
    branch: 'lane-alpha-0a1b2c',
    programId: PROGRAM,
    ticketId: TICKET,
    placement: { chosen: '', harness_source: 'only', weights: { load: 0.5 } },
    mutate: async (op, args) => { ops.push({ op, args }); },
    now: () => new Date(AT),
    deps: {
      createWorktree: async (request) => { ops.push({ op: 'createWorktree', request }); return { path: worktreePath }; },
      writeLaneMarker: async (request) => { ops.push({ op: 'marker', request }); return { path: '/repo/prog/.git/marker.json' }; },
    },
    endLaneAfterFailure: async () => { throw new Error('no failure here'); },
    refuse,
  });

  assert.equal(result.cwd, worktreePath);
  assert.deepEqual(result.workspace, { kind: 'git', path: worktreePath, branch: 'lane-alpha-0a1b2c' });
  assert.deepEqual(ops.map((entry) => entry.op), ['createWorktree', 'programLaneUpdate', 'marker'],
    'the worktree, then ONE placement update, then the marker');
  assert.deepEqual(ops[0].request, { repoRoot: '/repo/prog', name: 'lane-alpha-0a1b2c', branch: 'lane-alpha-0a1b2c' });
  assert.equal(ops[1].args.ticketId, TICKET);
  assert.equal(String(ops[1].args.updatedAt && ops[1].args.updatedAt.toISOString ? ops[1].args.updatedAt.toISOString() : ops[1].args.updatedAt), AT);
  assert.deepEqual(JSON.parse(ops[1].args.placementJson), {
    chosen: '', harness_source: 'only', weights: { load: 0.5 },
    workspace: { kind: 'git', path: worktreePath, branch: 'lane-alpha-0a1b2c' },
  }, 'the placement keeps everything it carried, plus the workspace');
  assert.deepEqual(ops[2].request, { worktreePath, programId: PROGRAM, ticketId: TICKET, branch: 'lane-alpha-0a1b2c' });
});

test('git: a failing worktree creator ends the lane and throws launch_failed/worktree_failed', async () => {
  const ended = [];
  await assert.rejects(prepareLaneWorkspace({
    workspace: { kind: 'git', path: '/repo/prog' }, repoRoot: '/repo/prog', branch: 'lane-alpha-0a1b2c',
    programId: PROGRAM, ticketId: TICKET, placement: {},
    mutate: async (op, args) => { ended.push({ op, args }); },
    now: () => new Date(AT),
    deps: { createWorktree: async () => { throw new Error('git worktree add failed'); } },
    endLaneAfterFailure: async (mutate, ticketId, detail) => { ended.push({ op: 'end', ticketId, detail }); },
    refuse,
  }), (error) => {
    assert.equal(error.code, 'launch_failed');
    assert.equal(error.detail, 'worktree_failed');
    assert.equal(error.ticket_id, TICKET);
    return true;
  });
  assert.deepEqual(ended.map((entry) => entry.op), ['end'], 'the lane is ended, and nothing else is written');
  assert.equal(ended[0].ticketId, TICKET);
  assert.equal(ended[0].detail.code, 'worktree_failed');
});

test('git: with no worktree creator wired there is no lane branch — the cwd is the repo root and nothing is written', async () => {
  const ops = [];
  const result = await prepareLaneWorkspace({
    workspace: { kind: 'git', path: '/repo/prog' }, repoRoot: '/repo/prog', branch: 'lane-alpha-0a1b2c',
    programId: PROGRAM, ticketId: TICKET, placement: { chosen: '' },
    mutate: async (op, args) => { ops.push({ op, args }); },
    now: () => new Date(AT), deps: {}, endLaneAfterFailure: async () => { throw new Error('never'); }, refuse,
  });
  assert.equal(result.cwd, '/repo/prog');
  assert.deepEqual(result.workspace, { kind: 'git', path: '/repo/prog', branch: 'lane-alpha-0a1b2c' });
  assert.deepEqual(ops, [], 'no worktree, no marker, no placement rewrite');
});

test('git: an unwritable marker is REPORTED and never fails the preparation (the lane then gates fully)', async () => {
  const reported = [];
  const original = console.error;
  console.error = (...args) => { reported.push(args.join(' ')); };
  let result;
  try {
    result = await prepareLaneWorkspace({
      workspace: { kind: 'git', path: '/repo/prog' }, repoRoot: '/repo/prog', branch: 'lane-alpha-0a1b2c',
      programId: PROGRAM, ticketId: TICKET, placement: { chosen: '' },
      mutate: async () => ({}),
      now: () => new Date(AT),
      deps: {
        createWorktree: async () => ({ path: '/repo/prog/.claude/worktrees/lane-alpha-0a1b2c' }),
        writeLaneMarker: async () => { throw new Error('git rev-parse --git-dir failed'); },
      },
      endLaneAfterFailure: async () => { throw new Error('never'); },
      refuse,
    });
  } finally {
    console.error = original;
  }
  assert.equal(result.cwd, '/repo/prog/.claude/worktrees/lane-alpha-0a1b2c');
  assert.equal(reported.length, 1);
  assert.match(reported[0], /could not write the program lane marker/);
});

// --- adopt-after-end: the old lane's marker must not survive into the adopting lane --------------------
//
// An ADOPTED worktree is SHARED with the session that already runs there, so this lane writes no marker
// of its own. But a worktree a lane ENDED in still carries that lane's marker (ticket X, trialArm B), and
// the pre-commit hook reads it: the new lane would then be gated as the OLD one -- demanding an arm-B
// checkpoint receipt the new (non-enrolled) lane can never produce. The add path clears it.

const { writeLaneMarker: realWriteLaneMarker, readLaneMarker: realReadLaneMarker } = require('../lib/program/lane-marker');

const OLD_TICKET = 'lane_00000000000000b2';

test('adopt-after-end: a worktree carrying an ENDED lane\'s marker is adopted and the stale marker is cleared', async () => {
  const dir = mkTemp('ctm-lane-adopt-');
  fs.mkdirSync(path.join(dir, '.git'));
  await realWriteLaneMarker({
    worktreePath: dir, programId: PROGRAM, ticketId: OLD_TICKET, branch: 'old-lane',
    trialId: 'trial_0000000000000001', trialArm: 'B',
  });
  assert.equal((await realReadLaneMarker(dir)).ticketId, OLD_TICKET, 'precondition: the old marker is really there');

  const result = await prepareLaneWorkspace({
    workspace: { kind: 'git', path: dir },
    adopt: { kind: 'worktree', path: dir },
    repoRoot: dir, branch: 'lane-adopted', programId: PROGRAM, ticketId: TICKET, placement: {},
    mutate: async () => ({}),
    now: () => new Date(AT),
    // The reads prepareAdoptedWorkspace makes about the worktree: a named branch, no MERGE_HEAD, clean.
    deps: { git: async () => ({ ok: true, stdout: '' }) },
    endLaneAfterFailure: async () => { throw new Error('an adopted workspace cannot fail on a worktree'); },
    refuse,
  });

  assert.equal(result.cwd, dir);
  assert.equal(result.workspace.adopted, true);
  // The whole point: no marker survives, so nothing names ticket X (or its trial arm B) any more.
  assert.equal(await realReadLaneMarker(dir), null, 'no marker names the ended lane');
  assert.equal(fs.existsSync(path.join(dir, '.git', 'ctm-program-lane.json')), false);
});

test('adopt-after-end: the adopt path asks to clear keyed on THIS lane\'s ticket, and never writes a marker', async () => {
  const dir = mkTemp('ctm-lane-adopt-own-');
  fs.mkdirSync(path.join(dir, '.git'));

  const cleared = [];
  const written = [];
  await prepareLaneWorkspace({
    workspace: { kind: 'git', path: dir },
    adopt: { kind: 'worktree', path: dir },
    repoRoot: dir, branch: 'lane-adopted', programId: PROGRAM, ticketId: TICKET, placement: {},
    mutate: async () => ({}),
    now: () => new Date(AT),
    deps: {
      git: async () => ({ ok: true, stdout: '' }),
      // Spy through the seam: the adopt path must ASK to clear (with THIS lane's ticket), and must never
      // write a marker for a worktree it did not create.
      clearLaneMarker: async (request) => { cleared.push(request); return { removed: false }; },
      writeLaneMarker: async (request) => { written.push(request); return { path: '/never' }; },
    },
    endLaneAfterFailure: async () => { throw new Error('never'); },
    refuse,
  });

  assert.deepEqual(cleared, [{ worktreePath: dir, keepTicketId: TICKET }], 'the stale-marker clear is asked for, keyed on this lane\'s ticket');
  assert.deepEqual(written, [], 'an adopted worktree is never marked by the adopting lane');
});

test('adopt-after-end: a clear failure is REPORTED and never fails the lane', async () => {
  const dir = mkTemp('ctm-lane-adopt-err-');
  fs.mkdirSync(path.join(dir, '.git'));
  const reported = [];
  const original = console.error;
  console.error = (...args) => { reported.push(args.join(' ')); };
  try {
    await prepareLaneWorkspace({
      workspace: { kind: 'git', path: dir },
      adopt: { kind: 'worktree', path: dir },
      repoRoot: dir, branch: 'lane-adopted', programId: PROGRAM, ticketId: TICKET, placement: {},
      mutate: async () => ({}),
      now: () => new Date(AT),
      deps: {
        git: async () => ({ ok: true, stdout: '' }),
        clearLaneMarker: async () => { throw new Error('EACCES: .git/ctm-program-lane.json'); },
      },
      endLaneAfterFailure: async () => { throw new Error('never'); },
      refuse,
    });
  } finally {
    console.error = original;
  }
  assert.equal(reported.length, 1, 'the failure is reported, not swallowed');
  assert.match(reported[0], /could not clear a stale program lane marker/);
});



// --- the module surface ------------------------------------------------------------------------

test('the module exports exactly the three functions it names', () => {
  assert.deepEqual(Object.keys(require('../lib/program/lane-workspace')).sort(),
    ['classifyLaneWorkspace', 'freshLaneFolderPath', 'prepareLaneWorkspace']);
});

test('the fixture ids used above are invented, not read from this machine', () => {
  assert.match(PROGRAM, /^prg_[0-9a-f]{16}$/);
  assert.match(TICKET, /^lane_[0-9a-f]{16}$/);
  assert.match(SESSION, /^[0-9a-f-]{36}$/);
});

// --- the same rules through the REAL createLane (its meta-tests) -----------
//
// These cases belong beside the ones above rather than in tests/program-lane-create.test.js: that file
// is already 1483 lines of its 1500-line cap (lint/file-size.config.json), so the workspace cases live here,
// with their own small fixture world. Everything below still runs the REAL createLane — the store is
// real, the classification is real, git is real — and only the launch, the worktree creator, the marker
// writer and the clock are spies.

const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const programsApi = require('../lib/api/programs');
const laneCreate = require('../lib/program/lane-create');
const { getProgram, listLanes } = require('../lib/program/store-read');

const EM = 'sess-em';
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
  const dbModule = {
    db,
    store,
    // The door's own two seams: `coreHandle` reads the handle, `programMutate` the owner mutation.
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getSetting: (key, def) => (key in settings ? settings[key] : def),
    flushWal: () => {},
  };
  return { db, store, mutate, dbModule, programId };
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
    scope_md: 'Land the alpha piece.',
    source_md: 'source bytes',
    repo_root: repoRoot,
    ...overrides,
  };
}

function depsFor(w, spies, overrides = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    staffingDeps: { getSetting: w.dbModule.getSetting, listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]) },
    machines: [machine()],
    launchDeps: {
      createSession: spies.createSession, submitPrompt: spies.submitPrompt,
      recordBriefSubmission: spies.recordBriefSubmission,
    },
    now: () => new Date(AT),
    ...overrides,
  };
}

/** The lane row as the store holds it. */
function laneRowOf(w, ticketId) {
  return w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
}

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

function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

function configureRoute(w, spies, extra = {}) {
  return programsApi.configure({
    dbModule: w.dbModule,
    listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]),
    machines: [machine()],
    createSession: spies.createSession,
    submitPrompt: spies.submitPrompt,
    recordBriefSubmission: spies.recordBriefSubmission,
    now: () => new Date(AT),
    ...extra,
  });
}

test('a repo_root that is not a repository is a FOLDER lane — it runs in place, with no worktree, no marker and nothing created', async () => {
  const folder = mkTemp('ctm-lane-plain-');
  const w = world();
  const spies = launchSpies();
  const worktrees = [];
  const markers = [];
  const result = await laneCreate.createLane(laneArgs(w.programId, folder), depsFor(w, spies, {
    createWorktree: async (request) => { worktrees.push(request); return { path: '/never' }; },
    writeLaneMarker: async (request) => { markers.push(request); return { path: '/never' }; },
  }));

  assert.equal(spies.calls.create.length, 1, 'the lane really launched');
  assert.equal(spies.calls.create[0].cwd, folder, 'the session runs in the folder itself');
  assert.deepEqual(worktrees, [], 'no worktree was asked for');
  assert.deepEqual(markers, [], 'and nothing was marked: there is no lane branch');
  assert.deepEqual(result.workspace, { kind: 'folder', path: folder, branch: null }, 'the result says which kind of lane it got');
  assert.equal(laneRowOf(w, result.ticket_id).repo_root, folder, 'the row holds the folder the lane runs in');
  assert.deepEqual(fs.readdirSync(folder), [], 'no .git, no .claude — the folder is exactly as it was');
});

test('an omitted repo_root gets a fresh CTM-owned folder under laneFolderRoot, mode 0700, recorded as the row\'s repo_root', async () => {
  const root = mkTemp('ctm-lane-owner-');
  const w = world();
  const spies = launchSpies();
  const result = await laneCreate.createLane(
    laneArgs(w.programId, ''), depsFor(w, spies, { laneFolderRoot: root }),
  );

  const cwd = spies.calls.create[0].cwd;
  assert.equal(path.dirname(cwd), path.join(root, w.programId), '<root>/<program_id>');
  assert.match(path.basename(cwd), /^lane-alpha-[0-9a-f]{6}$/, '<slug>-<6 random hex>');
  const stat = fs.statSync(cwd);
  assert.equal(stat.isDirectory(), true, 'the folder exists');
  assert.equal(stat.mode & 0o777, 0o700, 'and it is owner-only');
  assert.deepEqual(result.workspace, { kind: 'folder', path: cwd, branch: null });
  assert.equal(laneRowOf(w, result.ticket_id).repo_root, cwd, 'the column stays NOT NULL: it holds the folder');
});

test('an omitted repo_root on a CTM that wired no folder root is refused explicitly, and writes nothing', async () => {
  const w = world();
  const spies = launchSpies();
  await assert.rejects(
    laneCreate.createLane(laneArgs(w.programId, ''), depsFor(w, spies)),
    (error) => {
      assert.equal(error.code, 'invalid_request');
      assert.equal(error.field, 'repo_root');
      assert.equal(error.message, 'repo_root is required on this server.');
      return true;
    },
  );
  assert.equal(spies.calls.create.length, 0);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, 'no row, no session, no folder');
});

test('a git top level with one commit behaves exactly as today — the worktree creator, the branch, then the marker', async () => {
  const repo = await initWithCommit(mkTemp('ctm-lane-repo-'));
  const w = world();
  const spies = launchSpies();
  const worktrees = [];
  const markers = [];
  const result = await laneCreate.createLane(laneArgs(w.programId, repo), depsFor(w, spies, {
    machines: [machine({ repos: [repo] })],
    createWorktree: async (request) => { worktrees.push(request); return { path: path.join(repo, '.claude', 'worktrees', request.name) }; },
    writeLaneMarker: async (request) => { markers.push(request); return { path: '/marker' }; },
  }));

  const branch = `lane-alpha-${String(result.ticket_id).slice(-6)}`;
  const worktreePath = path.join(repo, '.claude', 'worktrees', branch);
  assert.deepEqual(worktrees, [{ repoRoot: repo, name: branch, branch }], 'the git path is unchanged');
  assert.deepEqual(markers, [{ worktreePath, programId: w.programId, ticketId: result.ticket_id, branch }]);
  assert.equal(spies.calls.create[0].cwd, worktreePath);
  assert.deepEqual(result.workspace, { kind: 'git', path: worktreePath, branch });
  assert.equal(laneRowOf(w, result.ticket_id).repo_root, repo, 'the row keeps the checkout, not the worktree');
});

test('a subfolder of a checkout, an unborn HEAD and a missing path are typed refusals — before any row, mkdir or worktree', async () => {
  const repo = await initWithCommit(mkTemp('ctm-lane-repo-'));
  const subfolder = path.join(repo, 'nested');
  fs.mkdirSync(subfolder);
  const unborn = mkTemp('ctm-lane-unborn-');
  await runGit(unborn, ['init', '-q', '--initial-branch=main']);
  const missing = path.join(mkTemp('ctm-lane-missing-'), 'gone');

  const cases = [
    [subfolder, 'repo_root_not_toplevel', (error) => assert.equal(error.toplevel, fs.realpathSync(repo), 'the refusal names the top level to pass')],
    [unborn, 'repo_has_no_commits', null],
    [missing, 'invalid_request', (error) => assert.equal(error.field, 'repo_root')],
  ];
  for (const [dir, code, extra] of cases) {
    const w = world();
    const spies = launchSpies();
    const worktrees = [];
    await assert.rejects(
      laneCreate.createLane(laneArgs(w.programId, dir), depsFor(w, spies, {
        createWorktree: async (request) => { worktrees.push(request); return { path: '/never' }; },
      })),
      (error) => {
        assert.equal(error.code, code, `${dir}: expected ${code}, got ${error.code}`);
        if (extra) extra(error);
        return true;
      },
    );
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, `${code}: no lane row`);
    assert.equal(spies.calls.create.length, 0, `${code}: nothing launched`);
    assert.deepEqual(worktrees, [], `${code}: no worktree was created`);
  }
  assert.equal(fs.existsSync(path.join(unborn, '.claude')), false, 'the unborn-HEAD repo is left untouched');
});

test('a folder lane passes repoRoot:"" to placement, so a machine with no repos is no longer repo_missing', async () => {
  const folder = mkTemp('ctm-lane-plain-');
  const w = world();
  const spies = launchSpies();
  const folderLane = await laneCreate.createLane(laneArgs(w.programId, folder), depsFor(w, spies, {
    machines: [machine({ repos: [] })],
  }));
  assert.equal(folderLane.machine, '', 'the local machine hosts it');
  assert.deepEqual(folderLane.placement.filtered, [], 'and no repo filter refused it');

  // The contrast that proves WHICH input changed: the same machine fact still refuses a git lane.
  const repo = await initWithCommit(mkTemp('ctm-lane-repo-'));
  const gitWorld = world();
  const gitSpies = launchSpies();
  await assert.rejects(
    laneCreate.createLane(laneArgs(gitWorld.programId, repo), depsFor(gitWorld, gitSpies, {
      machines: [machine({ repos: [] })],
    })),
    (error) => {
      assert.equal(error.code, 'no_feasible_machine');
      assert.deepEqual(error.filtered, [{ machine: '', reason: 'repo_missing' }]);
      return true;
    },
  );
  assert.equal(gitSpies.calls.create.length, 0);
});

test('the stored placement_json carries the workspace, and it equals the result\'s workspace (both kinds)', async () => {
  const folder = mkTemp('ctm-lane-plain-');
  const plainWorld = world();
  const plainSpies = launchSpies();
  const plain = await laneCreate.createLane(laneArgs(plainWorld.programId, folder), depsFor(plainWorld, plainSpies));
  assert.deepEqual(JSON.parse(laneRowOf(plainWorld, plain.ticket_id).placement_json).workspace, plain.workspace);

  const repo = await initWithCommit(mkTemp('ctm-lane-repo-'));
  const gitWorld = world();
  const gitSpies = launchSpies();
  const gitLane = await laneCreate.createLane(laneArgs(gitWorld.programId, repo), depsFor(gitWorld, gitSpies, {
    machines: [machine({ repos: [repo] })],
    createWorktree: async ({ name }) => ({ path: path.join(repo, '.claude', 'worktrees', name) }),
  }));
  assert.deepEqual(JSON.parse(laneRowOf(gitWorld, gitLane.ticket_id).placement_json).workspace, gitLane.workspace);
  assert.equal(gitLane.workspace.branch, `lane-alpha-${String(gitLane.ticket_id).slice(-6)}`,
    'the recorded branch is the one git cut, not the null step 6 wrote');
});

test('launch_failed is 502, the two folder refusals are 409, and 02-handle-post.js stays inside its line budget', () => {
  const lanePost = require('../lib/api/programs/parts/02-handle-post');
  assert.equal(lanePost.laneRefusalStatus('launch_failed'), 502, 'a failed launch is not a server fault');
  assert.equal(lanePost.laneRefusalStatus('repo_root_not_toplevel'), 409);
  assert.equal(lanePost.laneRefusalStatus('repo_has_no_commits'), 409);
  assert.equal(lanePost.laneRefusalStatus('no_feasible_machine'), 409, 'the other codes are unchanged');
  assert.equal(lanePost.laneRefusalStatus('economy_not_allowed'), 409);
  assert.equal(lanePost.laneRefusalStatus('nothing_known'), 500, 'and an untyped failure is still a 500');

  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'programs', 'parts', '02-handle-post.js'), 'utf8');
  const lines = source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
  assert.equal(lines <= 1500, true, `02-handle-post.js is ${lines} lines (max 1500)`);
});

test('the lane door answers 409 repo_root_not_toplevel with the top level, and 400 for a missing path', async () => {
  const repo = await initWithCommit(mkTemp('ctm-lane-repo-'));
  const subfolder = path.join(repo, 'nested');
  fs.mkdirSync(subfolder);
  const w = world();
  const spies = launchSpies();
  configureRoute(w, spies);
  const { handlePostLaneCreate } = programsApi._handlers();

  const payload = (repoRoot) => ({
    slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp', scope_md: 's', repo_root: repoRoot,
  });
  const nested = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostLaneCreate(
    jsonReq(payload(subfolder), { bearer: 'the-token', sessionId: EM }), nested, w.programId,
  ));
  assert.equal(nested.status, 409);
  const nestedBody = JSON.parse(nested.body);
  assert.equal(nestedBody.code, 'repo_root_not_toplevel');
  assert.equal(nestedBody.toplevel, fs.realpathSync(repo), 'the refusal body carries the top level to pass');
  assert.match(nestedBody.message, /is inside the git checkout/);

  const gone = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostLaneCreate(
    jsonReq(payload(path.join(subfolder, 'nope')), { bearer: 'the-token', sessionId: EM }), gone, w.programId,
  ));
  assert.equal(gone.status, 400);
  assert.equal(JSON.parse(gone.body).code, 'invalid_request');
  assert.equal(spies.calls.create.length, 0, 'neither refusal launched anything');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, 'and neither wrote a row');
});

test('the brief names its workspace right after `Machine:` — the plain folder, or the worktree and branch', async () => {
  const folder = mkTemp('ctm-lane-plain-');
  const plainWorld = world();
  const plainSpies = launchSpies();
  await laneCreate.createLane(laneArgs(plainWorld.programId, folder), depsFor(plainWorld, plainSpies));
  const plainArgs = plainSpies.calls.create[0].args;
  const plainLines = plainArgs[plainArgs.length - 1].split('\n');
  const machineAt = plainLines.findIndex((line) => line.startsWith('Machine: '));
  assert.equal(machineAt > 0, true, 'the brief has a Machine: line');
  assert.equal(plainLines[machineAt + 1],
    `Workspace: plain folder ${folder} (no git). There is nothing to commit, hand in or land: deliver with program_report.`);

  const repo = await initWithCommit(mkTemp('ctm-lane-repo-'));
  const gitWorld = world();
  const gitSpies = launchSpies();
  const gitLane = await laneCreate.createLane(laneArgs(gitWorld.programId, repo), depsFor(gitWorld, gitSpies, {
    machines: [machine({ repos: [repo] })],
    createWorktree: async ({ name }) => ({ path: path.join(repo, '.claude', 'worktrees', name) }),
  }));
  const gitArgs = gitSpies.calls.create[0].args;
  const gitLines = gitArgs[gitArgs.length - 1].split('\n');
  const gitMachineAt = gitLines.findIndex((line) => line.startsWith('Machine: '));
  assert.equal(gitLines[gitMachineAt + 1],
    `Workspace: git worktree ${gitLane.workspace.path} on branch ${gitLane.workspace.branch}.`);

  // The adopt path renders the same brief for a session that already runs: no workspace, no line.
  const adopted = laneCreate.renderLaneBrief({
    program: { label: 'Program One' }, laneSlug: 'lane-adopted', ticketId: TICKET,
    laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 's', sourceMd: 'x', rulings: [],
    modelChoice: { model: 'm', tier: 'default', reason: 'r' }, harness: 'claude-code', machine: '',
  });
  assert.equal(adopted.includes('Workspace:'), false, 'an adopted lane states no workspace');
});

test('meta-test: `git init` in a temp folder, then createLane — repo_has_no_commits, no row, no <folder>/.claude', async () => {
  // The exact sequence that exposed this: an EM that needed "a git repo" ran `git init`, and the create
  // then died inside `git worktree add … HEAD` with a 500 the EM read as "queued".
  const folder = mkTemp('ctm-lane-i2-');
  await runGit(folder, ['init', '-q', '--initial-branch=main']);
  const w = world();
  const spies = launchSpies();

  await assert.rejects(
    laneCreate.createLane(laneArgs(w.programId, folder), depsFor(w, spies)),
    (error) => {
      assert.equal(error.code, 'repo_has_no_commits');
      assert.equal(error.field, 'repo_root');
      assert.match(error.message, /Commit once, or pass a folder that is not a repository/);
      return true;
    },
  );
  assert.deepEqual(listLanes(w.db, w.programId), [], 'no lane row exists');
  assert.equal(fs.existsSync(path.join(folder, '.claude')), false, 'and no .claude/worktrees was created');
  assert.deepEqual(fs.readdirSync(folder), ['.git'], 'the folder holds only the .git the EM made');
  assert.equal(spies.calls.create.length, 0);
});

test('meta-test: a git lane\'s launch args are the pre-change shape — 8 keys, and the brief is the old brief exactly', async () => {
  const repo = await initWithCommit(mkTemp('ctm-lane-repo-'));
  const w = world();
  const spies = launchSpies();
  const argv = [];
  const result = await laneCreate.createLane(laneArgs(w.programId, repo), depsFor(w, spies, {
    machines: [machine({ repos: [repo] })],
    createWorktree: async ({ name }) => ({ path: path.join(repo, '.claude', 'worktrees', name) }),
    launch: async (input) => { argv.push(input); return { ok: true, ctm_session_id: 'sess-lane-launched' }; },
  }));

  assert.deepEqual(Object.keys(argv[0]).sort(),
    ['briefText', 'cwd', 'effort', 'harness', 'model', 'route', 'ticketId', 'title'],
    'no new key reached the launch (`workspace` is added to the RESULT, not to the launch)');
  assert.equal(argv[0].title, 'lane-alpha');
  assert.equal(argv[0].cwd, result.workspace.path);
  assert.equal(argv[0].harness, 'claude-code');

  // The brief is the pre-change brief plus EXACTLY the one workspace line: render it again with no workspace
  // (which is what every pre-change caller produced) and take the new line back out.
  const row = laneRowOf(w, result.ticket_id);
  const preChange = laneCreate.renderLaneBrief({
    program: getProgram(w.db, w.programId), laneSlug: row.slug, ticketId: row.ticket_id, laneClass: row.lane_class,
    whySession: row.why_session, scopeMd: row.scope_md, sourceMd: row.source_md, rulings: [],
    modelChoice: JSON.parse(row.model_choice_json), harness: row.harness, machine: row.machine_id,
  });
  const workspaceLine = `Workspace: git worktree ${result.workspace.path} on branch ${result.workspace.branch}.`;
  assert.equal(argv[0].briefText.replace(`${workspaceLine}\n`, ''), preChange,
    'the launch brief is byte-identical to the pre-change brief apart from the workspace line');
});

// The memda lane client now posts the
// literal `mine` (never an empty path segment) when its caller omits program_id, so the lane-create door
// must resolve it the way the `/api/programs/mine/*` doors do — the caller's OWN EM program when it has
// one, else '' (the sanctioned lane_create door, where lib/program/session-promotion.js promotes a
// non-member caller in place). This drives the REAL door; only `S.createLane` is a spy, so the assertion
// is on the exact program_id the door hands the store.
test('programId `mine` resolves to the caller\'s own EM program, or \'\'', async () => {
  const w = world();
  const spies = launchSpies();
  configureRoute(w, spies);
  const { handlePostLaneCreate } = programsApi._handlers();
  const state = require('../lib/api/programs/state');
  const originalCreateLane = state.createLane;
  const seen = [];
  state.createLane = async (args) => { seen.push(args); return { ticket_id: 'lane_spy' }; };
  try {
    const payload = { slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp', scope_md: 's' };

    // (1) a caller with NO membership row: `mine` becomes '' — the sanctioned lane_create door.
    const outsider = responseRecorder();
    await withRuntimeToken('the-token', async () => handlePostLaneCreate(
      jsonReq(payload, { bearer: 'the-token', sessionId: 'sess-outside' }), outsider, 'mine',
    ));
    assert.equal(outsider.status, 200, outsider.body);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].program_id, '', 'a non-member caller reaching `mine` passes no program id');

    // (2) the EM of a program: `mine` becomes that program's own id, read from the member row.
    const em = responseRecorder();
    await withRuntimeToken('the-token', async () => handlePostLaneCreate(
      jsonReq(payload, { bearer: 'the-token', sessionId: EM }), em, 'mine',
    ));
    assert.equal(em.status, 200, em.body);
    assert.equal(seen[1].program_id, w.programId, 'the EM\'s own program id');

    // (3) a named program id is passed through verbatim — never replaced by `mine`.
    const named = responseRecorder();
    await withRuntimeToken('the-token', async () => handlePostLaneCreate(
      jsonReq(payload, { bearer: 'the-token', sessionId: EM }), named, 'prg_explicit',
    ));
    assert.equal(named.status, 200, named.body);
    assert.equal(seen[2].program_id, 'prg_explicit');
  } finally {
    state.createLane = originalCreateLane;
  }
});
