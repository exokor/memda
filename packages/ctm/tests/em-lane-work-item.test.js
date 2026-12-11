'use strict';

// The soft em_lane_work field becomes
// ITEM-AWARE. Every act by a program EM used to get the same sentence; one EM
// received it on every act and never reacted. Now:
//
//   * the FULL sentence fires ONCE per (EM, item.key, UTC day); later acts on the same item get a
//     SHORT form naming the item and its act count;
//   * when the item is a LINKED git worktree that is not the EM's own checkout the field also
//     carries a ready `handover` — the exact memda_program_lane_create arguments, plus the branch
//     and whether a merge is in progress;
//   * none of this ever refuses, changes a status code or moves another response field.
//
// The git fixtures come from tests/helpers/git-repo-fixture.js — the shared spawn owner — so this
// file never imports child_process itself and stays unit-tier (tools/classify-test-tier.js's
// `uses-child-process` signal). Every repo is created under os.tmpdir() and removed in `after()`.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  EM_LANE_WORK_NOTICE,
  EM_LANE_WORK_HANDOVER_SENTENCE,
  MAX_EM_SESSIONS,
  MAX_ITEM_KEYS,
  laneSlugFromPath,
  noteEmLaneWork,
  emLaneWorkField,
  _sizesForTests,
  _resetForTests,
} = require('../lib/program/em-lane-work');
const { makeRepoTracker, gitIn } = require('./helpers/git-repo-fixture');

const tracker = makeRepoTracker();
const tmpDirs = [];
after(() => {
  tracker.cleanup();
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** A plain (non-repo) directory under os.tmpdir() — an item whose git facts simply are not readable. */
function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const EM = 'ctm-em-item-1';
const FULL = EM_LANE_WORK_NOTICE + EM_LANE_WORK_HANDOVER_SENTENCE;

/** The program-reader seam every other membership test uses: a role, a null context, or a throw. */
function emDeps(extra = {}) {
  return {
    programContextFor: () => ({ programId: 'prg_item', label: 'sa-em', role: 'em', ticketId: null, laneSlug: null, charterRepos: [] }),
    ...extra,
  };
}

/** A git dep that always fails — an item outside any repository, with no process spawned. */
const deadGit = { git: async () => { throw new Error('not a repository'); } };

/**
 * ONE registration of the sessions API with lib/api-router.js stubbed, then the group's real
 * `POST /api/sessions/delegate` row. The route handler resolves lib/api/sessions.js#S._deps at CALL
 * time, so one capture serves every case below (a second register() would trip the router's
 * duplicate-route check).
 */
function captureDelegateRoute(configureDeps) {
  const Module = require('node:module');
  const routerPath = require.resolve('../lib/api-router');
  const savedRouter = require.cache[routerPath];
  const captured = [];
  const stub = new Module(routerPath, null);
  stub.filename = routerPath;
  stub.loaded = true;
  stub.exports = { registerApiRoutes: (group, routes) => { for (const row of routes) captured.push({ group, ...row }); } };
  require.cache[routerPath] = stub;
  try {
    const sessionsApi = require('../lib/api/sessions');
    sessionsApi.configure(configureDeps);
    sessionsApi.register();
  } finally {
    if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
  }
  const route = captured.find((row) => row.method === 'POST' && row.path === '/api/sessions/delegate') || null;
  assert.ok(route, 'POST /api/sessions/delegate is registered');
  return route;
}

// ── FULL once per item per UTC day, SHORT (naming the item) afterwards ─────────────────────

describe('the notice is item-keyed and fires its sentence once per item per UTC day', () => {
  test('first act on X is FULL, the second on X is SHORT with acts_today 2, a first act on Y is FULL', async () => {
    _resetForTests();
    const x = tmpDir('ctm-em-item-x-') + '/x';
    const y = tmpDir('ctm-em-item-y-') + '/y';

    const first = await emLaneWorkField(EM, 'delegation', emDeps(deadGit), { key: x, cwd: x });
    assert.equal(first.notice, FULL, 'the first act on an item carries the full sentence');
    assert.deepEqual(first.item, { key: x, acts_today: 1 });
    assert.equal(first.handover, null, 'a plain directory has nothing to hand over');
    assert.equal(first.delegations, 1);
    assert.equal(first.landings, 0);

    const second = await emLaneWorkField(EM, 'delegation', emDeps(deadGit), { key: x, cwd: x });
    assert.equal(second.notice, `Still doing ${x} here (2 acts today).`, 'the later form names the item and its count');
    assert.deepEqual(second.item, { key: x, acts_today: 2 });
    assert.equal(second.delegations, 2, 'the per-EM counts keep moving as before');

    const other = await emLaneWorkField(EM, 'delegation', emDeps(deadGit), { key: y, cwd: y });
    assert.equal(other.notice, FULL, 'a different item is a first act again');
    assert.deepEqual(other.item, { key: y, acts_today: 1 });

    const xAgain = await emLaneWorkField(EM, 'delegation', emDeps(deadGit), { key: x, cwd: x });
    assert.deepEqual(xAgain.item, { key: x, acts_today: 3 }, 'the counter is per item, not per response');
  });

  test('the UTC day rolls the item count over — a new day is the FULL sentence again (injected clock)', async () => {
    _resetForTests();
    const x = tmpDir('ctm-em-item-roll-') + '/x';
    const day1 = Date.UTC(2026, 10, 19, 23, 59, 0);
    const day2 = day1 + 2 * 60 * 1000;

    const a = await emLaneWorkField(EM, 'delegation', emDeps({ ...deadGit, nowMs: day1 }), { key: x, cwd: x });
    assert.equal(a.notice, FULL);
    const b = await emLaneWorkField(EM, 'delegation', emDeps({ ...deadGit, nowMs: day1 + 1000 }), { key: x, cwd: x });
    assert.equal(b.item.acts_today, 2);
    const c = await emLaneWorkField(EM, 'delegation', emDeps({ ...deadGit, nowMs: day2 }), { key: x, cwd: x });
    assert.equal(c.notice, FULL, 'the same item on the next UTC day starts over');
    assert.equal(c.item.acts_today, 1);
  });

  test('no item keeps exactly the bare notice sentence, with item and handover null', async () => {
    _resetForTests();
    const res = await emLaneWorkField(EM, 'delegation', emDeps(deadGit));
    assert.deepEqual(res, {
      notice: EM_LANE_WORK_NOTICE,
      delegations: 1,
      landings: 0,
      item: null,
      handover: null,
    });
  });
});

// ── Through the real route: the caller passes the worker cwd it was given as the item ──────

// The delegate route is reached the way tests/delegate-worker-parent-resolution.test.js reaches it:
// lib/api-router.js is stubbed in require.cache for ONE registration and the group's real
// `POST /api/sessions/delegate` row is captured (a tests/ file must not require lib/api-router
// directly — tools/classify-test-tier.js reads that as an integration signal). No database, no worker,
// no port: `delegateWorker.createWorkerSession` is stubbed, so this stays a unit test.
describe('(route): the delegate 201 keys the notice on the worker cwd the request named', () => {
  const ROUTE_BEARER = ['em', 'lane', 'item', 'route'].join('-') + '-' + 'c'.repeat(24);
  let priorToken;
  let route = null;

  before(() => {
    priorToken = process.env.CTM_TOKEN; // Set in a hook, restored in after()
    process.env.CTM_TOKEN = ROUTE_BEARER;
    route = captureDelegateRoute({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      dbModule: {},
      programContextFor: () => ({ programId: 'prg_item', label: 'sa-em', role: 'em', ticketId: null, laneSlug: null, charterRepos: [] }),
      delegateWorker: {
        createWorkerSession: async () => ({
          accepted: true, agent_session_id: 'as-item-1', worker_profile: 'implementation',
          parent_ctm_session_id: EM, parent_resolution: 'live',
        }),
      },
    });
  });

  after(() => {
    if (priorToken === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = priorToken;
  });

  async function callDelegate(cwd) {
    const res = { statusCode: null, body: null };
    await route.handler(
      { method: 'POST', headers: { authorization: `Bearer ${ROUTE_BEARER}` }, _testBody: { brief_path: '/tmp/em-item-brief.md', cwd } },
      res,
    );
    return res;
  }

  test('two delegates naming the same cwd: FULL, then SHORT with acts_today 2 — and the 201 is otherwise untouched', async () => {
    _resetForTests();
    const dir = tmpDir('ctm-em-item-route-');
    const real = fs.realpathSync(dir);

    const first = await callDelegate(dir);
    assert.equal(first.statusCode, 201);
    assert.equal(first.body.lead_wake, 'wait', 'no other field of the 201 moved');
    assert.equal(first.body.em_lane_work.notice, FULL);
    assert.deepEqual(first.body.em_lane_work.item, { key: real, acts_today: 1 });
    assert.equal(first.body.em_lane_work.handover, null);
    assert.equal(first.body.em_lane_work.delegations, 1);

    const second = await callDelegate(dir);
    assert.equal(second.statusCode, 201);
    assert.equal(second.body.em_lane_work.notice, `Still doing ${real} here (2 acts today).`);
    assert.deepEqual(second.body.em_lane_work.item, { key: real, acts_today: 2 });
    assert.equal(second.body.em_lane_work.delegations, 2);
  });

  test('a delegate with no cwd keeps the bare notice sentence (item null)', async () => {
    _resetForTests();
    const res = await callDelegate(undefined);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.em_lane_work.notice, EM_LANE_WORK_NOTICE);
    assert.equal(res.body.em_lane_work.item, null);
    assert.equal(res.body.em_lane_work.handover, null);
  });
});

// ── The handover exists for a linked worktree, never for the EM's own checkout ────

/** A repository with ONE commit on `main` and a linked worktree at `wt-item` on `feat-item`. */
function repoWithLinkedWorktree({ merge = false } = {}) {
  const repo = tracker.make({ branch: 'main' });
  const wt = path.join(tmpDir('ctm-em-item-wt-'), 'wt-item');
  repo.git('worktree', 'add', '-q', '-b', 'feat-item', wt, 'main');
  if (merge) {
    const wtGit = gitIn(wt);
    fs.writeFileSync(path.join(wt, 'readme.txt'), 'worktree side\n');
    wtGit('add', 'readme.txt');
    wtGit('commit', '-q', '-m', 'worktree side');
    fs.writeFileSync(path.join(repo.dir, 'readme.txt'), 'main side\n');
    repo.git('add', 'readme.txt');
    repo.git('commit', '-q', '-m', 'main side');
    // A real conflicting merge: git exits 1 and leaves MERGE_HEAD in the worktree's git dir.
    assert.throws(() => wtGit('merge', 'main'), 'the fixture merge really conflicts');
  }
  return { repo: fs.realpathSync(repo.dir), wt: fs.realpathSync(wt) };
}

describe('the handover is offered for a linked worktree, never for the EM\'s own', () => {
  test('a linked worktree mid-merge carries the ready lane_create args', async () => {
    _resetForTests();
    const { repo, wt } = repoWithLinkedWorktree({ merge: true });
    const res = await emLaneWorkField(EM, 'delegation', emDeps(), { key: wt, cwd: wt });

    assert.ok(res.handover, 'a linked worktree is handover-able');
    assert.equal(res.handover.tool, 'memda_program_lane_create');
    assert.deepEqual(res.handover.args.adopt, { worktree: wt }, 'adopt.worktree is the realpath of the item cwd');
    assert.equal(res.handover.args.repo_root, repo, 'repo_root is the MAIN worktree, not the item');
    assert.equal(res.handover.merge_in_progress, true);
    assert.equal(res.handover.branch, 'feat-item');
    assert.match(res.handover.args.slug, /^[a-z][a-z0-9-]{1,23}$/, 'the slug obeys the lane rule');
    assert.equal(res.item.key, wt);
    assert.equal(res.notice, FULL);
  });

  test('a later act on the same linked worktree is SHORT and points at the handover', async () => {
    _resetForTests();
    const { wt } = repoWithLinkedWorktree({ merge: false });
    await emLaneWorkField(EM, 'delegation', emDeps(), { key: wt, cwd: wt });
    const res = await emLaneWorkField(EM, 'delegation', emDeps(), { key: wt, cwd: wt });
    assert.equal(res.notice, `Still doing ${wt} here (2 acts today). A lane can take it: see handover.`);
    assert.ok(res.handover, 'the arguments are still there to copy');
    assert.equal(res.handover.merge_in_progress, false);
  });

  test('the main checkout is not a linked worktree — no handover', async () => {
    _resetForTests();
    const { repo } = repoWithLinkedWorktree({ merge: false });
    const res = await emLaneWorkField(EM, 'delegation', emDeps(), { key: repo, cwd: repo });
    assert.equal(res.handover, null);
    assert.deepEqual(res.item, { key: repo, acts_today: 1 }, 'the item is still counted');
  });

  test('the EM session\'s OWN worktree is not an item to hand over', async () => {
    _resetForTests();
    const { wt } = repoWithLinkedWorktree({ merge: true });
    const res = await emLaneWorkField(EM, 'delegation', emDeps({ getSession: () => ({ cwd: wt }) }), { key: wt, cwd: wt });
    assert.equal(res.handover, null, 'a linked worktree, but it is the EM\'s own checkout');
    assert.deepEqual(res.item, { key: wt, acts_today: 1 });
  });

  test('a directory outside any repository never produces a handover or a rejection', async () => {
    _resetForTests();
    const plain = tmpDir('ctm-em-item-plain-');
    const res = await emLaneWorkField(EM, 'delegation', emDeps(), { key: plain, cwd: plain });
    assert.equal(res.handover, null);
    assert.equal(res.item.key, plain);
  });
});

// ── Every non-EM caller is exactly as it was ──────────────────────────────────────────────

describe('a non-EM caller carries no field at all', () => {
  const cases = [
    ['tl', { programContextFor: () => ({ programId: 'p', label: 'sa', role: 'tl' }) }],
    ['no program', { programContextFor: () => null }],
    ['throwing read', { programContextFor: () => { throw new Error('program read failed'); } }],
  ];
  for (const [name, deps] of cases) {
    test(`${name}: emLaneWorkField resolves null and bumps nothing`, async () => {
      _resetForTests();
      const before = _sizesForTests();
      const res = await emLaneWorkField(EM, 'delegation', deps, { key: '/tmp/whatever', cwd: '/tmp/whatever' });
      assert.equal(res, null, name);
      assert.deepEqual(_sizesForTests(), before, `${name}: no counter moved`);
    });
  }

  test('an unknown (empty) session id is null too', async () => {
    _resetForTests();
    assert.equal(await emLaneWorkField('', 'delegation', emDeps(), { key: '/x', cwd: '/x' }), null);
  });
});

// ── The meta test — never throws, always the documented shape, maps stay bounded ──────────

describe('throwing deps never throw, and both maps stay bounded', () => {
  test('200 acts across 50 items with program/git deps failing in turn: null or the documented shape', async () => {
    _resetForTests();
    const items = Array.from({ length: 50 }, (_, i) => `/tmp/em-meta-item-${i}`);
    let calls = 0;
    for (let n = 0; n < 200; n += 1) {
      const contextThrows = n % 7 === 0;
      const gitThrows = n % 5 === 0;
      const deps = {
        programContextFor: () => {
          if (contextThrows) throw new Error('program read failed');
          return { programId: 'prg', label: 'sa-em', role: n % 11 === 0 ? 'tl' : 'em' };
        },
        git: async () => { if (gitThrows) throw new Error('git failed'); return ''; },
        realpath: async (p) => { if (gitThrows) throw new Error('realpath failed'); return p; },
      };
      const key = items[n % items.length];
      const res = await emLaneWorkField(`ctm-em-meta-${n % 3}`, 'delegation', deps, { key, cwd: key });
      calls += 1;
      if (res === null) continue;
      assert.equal(typeof res.notice, 'string');
      assert.equal(typeof res.delegations, 'number');
      assert.equal(typeof res.landings, 'number');
      assert.ok(res.item === null || (typeof res.item.key === 'string' && Number.isInteger(res.item.acts_today)));
      assert.ok(res.handover === null || (typeof res.handover.tool === 'string' && typeof res.handover.args === 'object'));
    }
    assert.equal(calls, 200, 'every call answered (nothing was skipped over a failure)');
  });

  test('the item and session maps stay inside their bounds under 3000 more items', async () => {
    _resetForTests();
    const deps = emDeps(deadGit);
    for (let i = 0; i < 3000; i += 1) {
      const key = `/tmp/em-bound-item-${i}`;
      assert.ok((await emLaneWorkField('ctm-em-bound', 'delegation', deps, { key, cwd: key })) !== undefined);
    }
    for (let i = 0; i < MAX_EM_SESSIONS + 100; i += 1) noteEmLaneWork(`ctm-em-bound-${i}`, 'delegation');
    const sizes = _sizesForTests();
    assert.ok(sizes.items <= MAX_ITEM_KEYS, `items ${sizes.items} <= ${MAX_ITEM_KEYS}`);
    assert.ok(sizes.sessions <= MAX_EM_SESSIONS, `sessions ${sizes.sessions} <= ${MAX_EM_SESSIONS}`);
  });
});

// ── the slug rule the handover's slug must satisfy ───────────────────────────────────────────────

test('laneSlugFromPath obeys ^[a-z][a-z0-9-]{1,23}$', () => {
  assert.equal(laneSlugFromPath('/x/My_Worktree'), 'my-worktree');
  assert.equal(laneSlugFromPath('/x/em-lane-decision'), 'em-lane-decision');
  assert.match(laneSlugFromPath('/x/' + 'A'.repeat(60)), /^[a-z][a-z0-9-]{1,23}$/);
  assert.match(laneSlugFromPath('/x/123'), /^[a-z][a-z0-9-]{1,23}$/);
  assert.match(laneSlugFromPath('/x/a'), /^[a-z][a-z0-9-]{1,23}$/);
  assert.match(laneSlugFromPath(''), /^[a-z][a-z0-9-]{1,23}$/);
  assert.ok(laneSlugFromPath('/x/' + 'A'.repeat(60)).length <= 24);
});
