'use strict';

// The disk reaper's OWNERSHIP read — `GET /api/disk-reaper/ownership` (lib/api/disk-reaper.js).
//
// The route is driven directly (no booted server, no bound port): the handler is a pure
// function of the SQLite tables plus the injected session matcher, so every assertion below is
// about the RULES, not about HTTP plumbing. Two data sources, exercised two ways:
//
//   * the ownership and shape probes run on an in-memory db built with the repo's OWN DDL
//     (`ensureProgramStoreSchema`, `ensureOneOffAttempts`) so the columns are the production ones;
//   * the "CTM has never run a program" case runs on the shared `temp-db` fixture (`withClonedDb`),
//     a real CTM boot's bytes, where the ensure-only tables (`program_lanes`, `oneoff_attempts`)
//     genuinely do not exist — the route must still answer 200.
//
// `require('../db')` is deliberately absent: tools/classify-test-tier.js counts it (HEAVY_REQUIRE_RE)
// as an integration signal, and this file is a unit-tier `tests/` file. The route's db seam is a
// one-method stub instead (`{ getDomainDb, getDb }`), which is exactly the `configure()` injection
// point server/init/12.js uses.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { ensureProgramStoreSchema } = require('../lib/migrations/v64-program-store');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
const { withClonedDb } = require('./helpers/temp-db');

const reaper = require('../lib/api/disk-reaper');

const OWNERSHIP_PATH = '/api/disk-reaper/ownership';

// The three tables the route reads, with the exact columns it needs. `startup_tasks` has no exported
// ensure (its DDL lives in db/parts/12-run-migrations.js:645-687, inside the boot runner), so the
// six columns this route reads are spelled here.
const STARTUP_TASKS_DDL = `
  CREATE TABLE IF NOT EXISTS startup_tasks (
    ctm_session_id TEXT,
    label TEXT,
    cwd TEXT,
    status TEXT DEFAULT 'running',
    worktree_path TEXT DEFAULT NULL,
    branch TEXT,
    exited_at TEXT DEFAULT '',
    last_heartbeat TEXT DEFAULT ''
  )`;

function openDb() {
  const db = new Database(':memory:');
  ensureProgramStoreSchema({ getDb: () => db });
  ensureOneOffAttempts(db);
  db.exec(STARTUP_TASKS_DDL);
  return db;
}

function fakeRes() {
  return {
    status: null,
    headers: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(text) { this.body = JSON.parse(String(text)); },
  };
}

/** The one-off row shape the v71 DDL demands (family/work_kind/created_at/hard_cap_at are NOT NULL). */
function insertOneOff(db, { id, worktreePath, state, repoRoot = '/repo', endedAt = null }) {
  db.prepare(`INSERT INTO oneoff_attempts
      (id, family, work_kind, work_keys, landing_root, repo_root, worktree_path, branch, base_ref,
       state, created_at, hard_cap_at, progress_at, ended_at)
      VALUES (?,?,?,'[]','',?,?,'','main',?,?,?,?,?)`)
    .run(id, 'red_fixer', 'fix_request', repoRoot, worktreePath, state, 1, 2, 3, endedAt);
}

/**
 * Drive the handler exactly once. Every seam is passed on EVERY call because `configure()` is
 * sparse-and-sticky (it ignores null/undefined), so a later test cannot inherit an earlier one's
 * matcher.
 */
async function callOwnership({ db, finder = () => null, identity = () => ({ instanceId: 'inst-test-1' }) } = {}) {
  reaper.configure({
    dbModule: { getDomainDb: () => db, getDb: () => db },
    findActiveSessionForWorktree: finder,
    getInstanceIdentity: identity,
  });
  const res = fakeRes();
  await reaper.apiOwnership({ method: 'GET', url: OWNERSHIP_PATH }, res);
  return res;
}

function ownersFor(body, worktreePath) {
  const wt = body.worktrees.find((entry) => entry.path === worktreePath);
  return wt ? wt.owners : null;
}

// Every mkdtemp this file makes is recorded and removed in one `after`: the shared root the
// assertions name, plus the per-test repo roots the realpath probe needs.
const _tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  _tmpDirs.push(dir);
  return dir;
}
let _tmpRoot = null;
function tmpRoot() {
  if (!_tmpRoot) _tmpRoot = mkTmp('ctm-disk-reaper-');
  return _tmpRoot;
}
test.after(() => {
  for (const dir of _tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// -------------------------------------------------------------------------------------------
// A lane with `ended_json` set reports ended:true; without it, false.
// -------------------------------------------------------------------------------------------

test('a program_lane reports ended from ended_json, and its worktree comes from placement_json.workspace.path', async () => {
  const db = openDb();
  try {
    const wtLive = path.join(tmpRoot(), 'lane-live');
    const wtEnded = path.join(tmpRoot(), 'lane-ended');
    fs.mkdirSync(wtLive, { recursive: true });
    fs.mkdirSync(wtEnded, { recursive: true });

    db.prepare(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at)
                VALUES ('prog-1','prog-1','Program 1','sess-em','{}',1,'active','2026-12-03T00:00:00Z','2026-12-03T00:00:00Z')`).run();
    const lane = (ticket, wtPath, endedJson) => db.prepare(
      `INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md,
                                  repo_root, ctm_session_id, machine_id, model_choice_json, placement_json, created_at, updated_at, ended_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      ticket, 'prog-1', ticket, ticket, 'implementation', 'multi_wp', '', '',
      tmpRoot(), `sess-${ticket}`, '', '{}',
      JSON.stringify({ workspace: { path: wtPath } }),
      '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z', endedJson,
    );
    lane('lane-live', wtLive, null);
    lane('lane-ended', wtEnded, JSON.stringify({ at: '2026-12-03T01:00:00Z', reason: 'landed' }));

    const res = await callOwnership({ db });
    assert.equal(res.status, 200);
    assert.equal(res.body.machine_id, 'inst-test-1');

    assert.deepEqual(ownersFor(res.body, wtLive), [
      { kind: 'lane', id: 'lane-live', role: null, ended: false, last_activity_at: null },
    ]);
    assert.deepEqual(ownersFor(res.body, wtEnded), [
      { kind: 'lane', id: 'lane-ended', role: null, ended: true, last_activity_at: null },
    ]);
    assert.deepEqual(res.body.repos, [fs.realpathSync(tmpRoot())]);
  } finally {
    db.close();
  }
});

// -------------------------------------------------------------------------------------------
// A live session's worktree reports ended:false; once its close is accepted, ended:true.
// -------------------------------------------------------------------------------------------

test('a session owner is ended only when it is not live AND its startup_tasks row is not running', async () => {
  const db = openDb();
  try {
    const wt = path.join(tmpRoot(), 'sess-a');
    fs.mkdirSync(wt, { recursive: true });
    db.prepare(`INSERT INTO startup_tasks (ctm_session_id, worktree_path, cwd, status, exited_at, last_heartbeat)
                VALUES ('sess-live',?,?,'running','','2026-12-03T10:00:00Z')`).run(wt, wt);

    // The matcher stub has the helper's own shape (server/parts/51-compute-worktree.js:29-37):
    // a session the owner has closed is missing from the `includeClosing:false` answer but is still
    // in `S.sessions` until its exit teardown, so the closing-inclusive answer still returns it. The
    // stub records the opts it was handed, so the route's two questions are asserted, not assumed.
    const seen = [];
    let closing = false;
    const finder = (wtArg, opts = {}) => {
      seen.push({ path: wtArg && wtArg.path, opts });
      if (closing && opts.includeClosing === false) return null;
      return { id: 'sess-live', worktree_path: wt };
    };

    const live = await callOwnership({ db, finder });
    assert.deepEqual(ownersFor(live.body, wt), [
      { kind: 'session', id: 'sess-live', role: null, ended: false, last_activity_at: '2026-12-03T10:00:00.000Z' },
    ]);

    // The user hit × — the PTY path stamps `_userCloseAccepted` (39-handle-kill.js:391), the
    // matcher then declines the session, and the close-discard contract says the
    // worktree reports ended:true even though `startup_tasks.status` is still 'running'.
    closing = true;
    const closed = await callOwnership({ db, finder });
    assert.equal(ownersFor(closed.body, wt)[0].ended, true);

    assert.equal(seen[0].path, wt, 'the matcher is handed the stored worktree path');
    assert.ok(seen.some((call) => call.opts && call.opts.includeClosing === false),
      `the route asks the matcher whether a session is live here (saw ${JSON.stringify(seen)})`);
    assert.ok(seen.some((call) => call.opts && call.opts.includeClosing === true),
      `and again including closing sessions — the map half of the close-accepted case (saw ${JSON.stringify(seen)})`);
  } finally {
    db.close();
  }
});

test('last_activity_at is max(last_heartbeat, exited_at), and a not-running row is ended even with no exit stamp', async () => {
  const db = openDb();
  try {
    const wt = path.join(tmpRoot(), 'sess-b');
    fs.mkdirSync(wt, { recursive: true });
    db.prepare(`INSERT INTO startup_tasks (ctm_session_id, worktree_path, status, exited_at, last_heartbeat)
                VALUES ('sess-b',?,'exited','2026-12-03T12:00:00Z','2026-12-03T09:00:00Z')`).run(wt);

    const res = await callOwnership({ db });
    assert.deepEqual(ownersFor(res.body, wt), [
      { kind: 'session', id: 'sess-b', role: null, ended: true, last_activity_at: '2026-12-03T12:00:00.000Z' },
    ]);

    // Records written before `worktree_path` existed fall back to `cwd` — the same pair the
    // matcher reads.
    const wt2 = path.join(tmpRoot(), 'sess-c');
    fs.mkdirSync(wt2, { recursive: true });
    db.prepare(`INSERT INTO startup_tasks (ctm_session_id, worktree_path, cwd, status) VALUES ('sess-c',NULL,?,'running')`).run(wt2);
    const res2 = await callOwnership({ db });
    assert.deepEqual(ownersFor(res2.body, wt2), [
      { kind: 'session', id: 'sess-c', role: null, ended: false, last_activity_at: null },
    ]);
  } finally {
    db.close();
  }
});

// -------------------------------------------------------------------------------------------
// A terminal one-off reports ended:true.
// -------------------------------------------------------------------------------------------

test('every terminal oneoff_attempts state reports ended:true, and a live state does not', async () => {
  const db = openDb();
  try {
    const terminal = ['landed', 'superseded', 'dropped', 'escalated', 'reaped'];
    for (const [index, state] of [...terminal, 'running', 'spawning', 'ending'].entries()) {
      const wt = path.join(tmpRoot(), `oneoff-${state}`);
      fs.mkdirSync(wt, { recursive: true });
      // `ended_at` is INTEGER epoch-ms (v71), and the route reports it as ISO.
      insertOneOff(db, { id: `off-${state}`, worktreePath: wt, state, endedAt: index === 0 ? Date.parse('2026-12-03T11:00:00Z') : null });
    }

    const res = await callOwnership({ db });
    for (const state of terminal) {
      assert.deepEqual(ownersFor(res.body, path.join(tmpRoot(), `oneoff-${state}`)), [
        {
          kind: 'oneoff',
          id: `off-${state}`,
          role: null,
          ended: true,
          last_activity_at: state === 'landed' ? '2026-12-03T11:00:00.000Z' : null,
        },
      ], `${state} is terminal`);
    }
    for (const state of ['running', 'spawning', 'ending']) {
      assert.equal(ownersFor(res.body, path.join(tmpRoot(), `oneoff-${state}`))[0].ended, false,
        `${state} is a live state`);
    }
  } finally {
    db.close();
  }
});

// -------------------------------------------------------------------------------------------
// An EM session reports role:'em'.
// -------------------------------------------------------------------------------------------

test("role:'em' comes from programs.em_ctm_session_id; every other owner is role:null", async () => {
  const db = openDb();
  try {
    const wtEm = path.join(tmpRoot(), 'sess-em');
    const wtPlain = path.join(tmpRoot(), 'sess-plain');
    fs.mkdirSync(wtEm, { recursive: true });
    fs.mkdirSync(wtPlain, { recursive: true });
    db.prepare(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at)
                VALUES ('prog-1','prog-1','Program 1','sess-em-id','{}',1,'active','2026-12-03T00:00:00Z','2026-12-03T00:00:00Z')`).run();
    db.prepare(`INSERT INTO startup_tasks (ctm_session_id, worktree_path, status) VALUES ('sess-em-id',?,'running')`).run(wtEm);
    db.prepare(`INSERT INTO startup_tasks (ctm_session_id, worktree_path, status) VALUES ('sess-plain-id',?,'running')`).run(wtPlain);

    const res = await callOwnership({ db });
    assert.equal(ownersFor(res.body, wtEm)[0].role, 'em', 'the program EM session is marked');
    assert.equal(ownersFor(res.body, wtPlain)[0].role, null, 'a non-EM session is not');
  } finally {
    db.close();
  }
});

// -------------------------------------------------------------------------------------------
// A non-loopback caller without a token is refused by the auth rule.
// -------------------------------------------------------------------------------------------

test('the route carries a read rule, and an unauthenticated non-loopback caller is refused', async () => {
  const rule = getHttpAuthRule('GET', OWNERSHIP_PATH);
  assert.ok(rule, 'GET /api/disk-reaper/ownership has an auth rule (lib/auth-rules/init/03.js)');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false, 'a read never mutates');
  assert.equal(rule.stepUp, 'never', 'a loopback read needs no step-up');
  assert.equal(rule.reach, undefined, 'not a reach-forwarded route, so it carries no reach tag');

  const anonymous = authorize({ authenticated: false, isLoopback: false, scopes: new Set() }, rule);
  assert.equal(anonymous.ok, false);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.code, 'unauthorized');

  // An authenticated remote with read scope is admitted, and one without a scope is not.
  assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: new Set(['read']) }, rule).ok, true);
  assert.equal(
    authorize({ authenticated: true, isLoopback: false, scopes: new Set() }, rule).code,
    'insufficient_scope',
  );
});

// The reaper pre-registers its three rows in the SAME appended block as the ownership
// row (lib/auth-rules/init/03.js) BEFORE their handlers exist: the schema fixes the classes (status
// `read`; run/alarm-check `admin`) and writing them down early keeps the "every post-wall
// surface has an explicit row" true the moment the routes are registered. This pins that table shape
// so the rows cannot silently drift while they are still unregistered. A rule with no route is inert
// (nothing dispatches it); the wall's refusal for an unruled path (`auth_rule_missing`) is the other
// closed direction, so pre-registering can only be a deliberate widening of the record, never a hole.
test('the status/run/alarm rows are pre-registered with their classes', () => {
  const status = getHttpAuthRule('GET', '/api/disk-reaper/status');
  assert.ok(status, 'GET /api/disk-reaper/status has a pre-registered rule');
  assert.equal(status.scope, 'read');
  assert.equal(status.mutation, false);
  assert.equal(status.reach, undefined);

  for (const p of ['/api/disk-reaper/run', '/api/disk-reaper/alarm-check']) {
    const write = getHttpAuthRule('POST', p);
    assert.ok(write, `POST ${p} has a pre-registered rule`);
    assert.equal(write.scope, 'admin', `${p} is an owner action`);
    // `mutation: true` is the browser-origin-gate contract for a POST that spawns a process /
    // dispatches a toast — see tests/auth-rules-mutation-census.test.js. Not a copied default.
    assert.equal(write.mutation, true, `${p} is a mutation`);
    assert.equal(write.reach, undefined, `${p} carries no reach tag`);
    // Lead decision: both writes are loopbackOnly (the POST /api/lane-probe/run tuple), so a
    // remote caller can never spawn the reaper or a push storm on the owner's box.
    assert.equal(write.loopbackOnly, true, `${p} is loopback-only`);
  }
  // Only the exact GET/POST spellings above: the same paths under another method stay unruled.
  assert.equal(getHttpAuthRule('POST', '/api/disk-reaper/ownership'), null);
  assert.equal(getHttpAuthRule('GET', '/api/disk-reaper/run'), null);
});

// -------------------------------------------------------------------------------------------
// Shape + degradation probes (extra rules; "unknown ownership is the safe
// direction").
// -------------------------------------------------------------------------------------------

test('probe: repos is the distinct realpath of the local lanes + one-offs, and a remote lane is skipped', async () => {
  const db = openDb();
  try {
    const localRoot = mkTmp('ctm-disk-reaper-repo-');
    const otherRoot = mkTmp('ctm-disk-reaper-repo2-');
    // A symlinked spelling of localRoot: the route must report the real path, not the link.
    const link = path.join(tmpRoot(), 'repo-link');
    try { fs.rmSync(link, { force: true }); } catch { /* expected: nothing to remove */ }
    fs.symlinkSync(localRoot, link);
    const wtLocal = path.join(localRoot, 'wt');
    const wtRemote = path.join(tmpRoot(), 'wt-remote');
    fs.mkdirSync(wtLocal, { recursive: true });
    fs.mkdirSync(wtRemote, { recursive: true });

    db.prepare(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at)
                VALUES ('prog-1','prog-1','P','s','{}',1,'active','x','x')`).run();
    const lane = db.prepare(`INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root, machine_id, model_choice_json, placement_json, created_at, updated_at)
                             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    lane.run('lane-local', 'prog-1', 'lane-local', 't', 'implementation', 'multi_wp', '', '', link, '', '{}', JSON.stringify({ workspace: { path: wtLocal } }), 'x', 'x');
    lane.run('lane-remote', 'prog-1', 'lane-remote', 't', 'implementation', 'multi_wp', '', '', otherRoot, 'box-2', '{}', JSON.stringify({ workspace: { path: wtRemote } }), 'x', 'x');

    const res = await callOwnership({ db });
    assert.deepEqual(res.body.repos, [localRoot], 'one distinct realpath, and only for THIS machine');
    assert.equal(ownersFor(res.body, wtLocal)[0].id, 'lane-local');
    assert.equal(res.body.worktrees.some((entry) => entry.path === wtRemote), false, 'a remote lane has no worktree here');
  } finally {
    db.close();
  }
});

test('probe: several owners on one path keep their own `ended` (the caller ANDs them)', async () => {
  const db = openDb();
  try {
    const wt = path.join(tmpRoot(), 'shared-wt');
    fs.mkdirSync(wt, { recursive: true });
    db.prepare(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at)
                VALUES ('prog-1','prog-1','P','s','{}',1,'active','x','x')`).run();
    db.prepare(`INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root, machine_id, model_choice_json, placement_json, created_at, updated_at, ended_json)
                VALUES ('lane-1','prog-1','lane-1','t','implementation','multi_wp','','','/repo','','{}',?, 'x','x',? )`)
      .run(JSON.stringify({ workspace: { path: wt } }), JSON.stringify({ at: 'x' }));
    db.prepare(`INSERT INTO startup_tasks (ctm_session_id, worktree_path, status) VALUES ('sess-live',?,'running')`).run(wt);
    insertOneOff(db, { id: 'off-1', worktreePath: wt, state: 'reaped' });

    const res = await callOwnership({ db });
    const owners = ownersFor(res.body, wt);
    assert.equal(owners.length, 3, 'the ended lane, the live session and the reaped one-off all own the path');
    const byKind = Object.fromEntries(owners.map((owner) => [owner.kind, owner.ended]));
    assert.deepEqual(byKind, { lane: true, session: false, oneoff: true });
    // "a path with several owners is ended only if all are" — the route reports the facts; the
    // caller's rule is exactly this AND.
    assert.equal(owners.every((owner) => owner.ended), false);
  } finally {
    db.close();
  }
});

test('probe: absent/malformed placement_json, a missing path and a missing table all degrade, never throw', async () => {
  const db = openDb();
  try {
    db.prepare(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at)
                VALUES ('prog-1','prog-1','P','s','{}',1,'active','x','x')`).run();
    const lane = db.prepare(`INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root, machine_id, model_choice_json, placement_json, created_at, updated_at)
                             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    lane.run('lane-null', 'prog-1', 'lane-null', 't', 'implementation', 'multi_wp', '', '', '/repo', '', '{}', null, 'x', 'x');
    lane.run('lane-junk', 'prog-1', 'lane-junk', 't', 'implementation', 'multi_wp', '', '', '/repo', '', '{}', 'not json', 'x', 'x');
    lane.run('lane-nokey', 'prog-1', 'lane-nokey', 't', 'implementation', 'multi_wp', '', '', '/repo', '', '{}', JSON.stringify({ workspace: {} }), 'x', 'x');
    // A path that no longer exists is reported unchanged (the reaper's own already-deleted case).
    const gone = path.join(tmpRoot(), 'gone-does-not-exist');
    lane.run('lane-gone', 'prog-1', 'lane-gone', 't', 'implementation', 'multi_wp', '', '', '/repo', '', '{}', JSON.stringify({ workspace: { path: gone } }), 'x', 'x');

    const res = await callOwnership({ db });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.worktrees.map((entry) => entry.path), [gone], 'only the lane with a usable path is a worktree');
  } finally {
    db.close();
  }
});

test('probe: a throwing session matcher / identity reader and a db-less process still answer 200', async () => {
  const db = openDb();
  try {
    const wt = path.join(tmpRoot(), 'sess-throw');
    fs.mkdirSync(wt, { recursive: true });
    db.prepare(`INSERT INTO startup_tasks (ctm_session_id, worktree_path, status, exited_at) VALUES ('sess-x',?,'exited','2026-12-03T08:00:00Z')`).run(wt);
    db.prepare(`INSERT INTO startup_tasks (ctm_session_id, worktree_path, status) VALUES ('sess-y',?,'running')`).run(
      path.join(tmpRoot(), 'sess-y'),
    );

    const res = await callOwnership({
      db,
      finder: () => { throw new Error('matcher unavailable'); },
      identity: () => { throw new Error('identity not ready'); },
    });
    assert.equal(res.status, 200, 'an unanswerable matcher/identity is not a route failure');
    assert.equal(res.body.machine_id, '', 'no identity source -> empty machine_id, never a guess');
    assert.equal(ownersFor(res.body, wt)[0].ended, true, 'the persisted row alone decides (exited => ended)');

    // No db handle at all (a bare harness): every table reads as empty, the route still answers.
    const bare = await callOwnership({ db: null });
    assert.equal(bare.status, 200);
    assert.deepEqual(bare.body.worktrees, []);
    assert.deepEqual(bare.body.repos, []);
  } finally {
    db.close();
  }
});

test('probe: on a real CTM boot that has never run a program, the ensure-only tables are absent and the answer is empty', async () => {
  // The shared temp-db fixture: real CTM bytes. `program_lanes`/`programs`/`oneoff_attempts` are
  // ENSURE-ONLY (v64/v71 — "nothing calls this module at boot"), so they genuinely do not exist
  // here; only `startup_tasks` does. The route must not read that as a failure, and `machine_id`
  // must come from the clone's own minted identity.
  await withClonedDb(async () => {
    reaper.configure({
      // `null` CLEARS a seam, so the route's own lazy `require('../../db')` /
      // `require('../instance-identity-access')` are what run — over the live clone.
      dbModule: null,
      getInstanceIdentity: null,
      findActiveSessionForWorktree: () => null,
    });
    const res = fakeRes();
    await reaper.apiOwnership({ method: 'GET', url: OWNERSHIP_PATH }, res);
    assert.equal(res.status, 200);
    assert.equal(typeof res.body.machine_id, 'string');
    assert.ok(res.body.machine_id.length > 0, 'the clone mints a real instance id');
    assert.deepEqual(res.body.worktrees, []);
    assert.deepEqual(res.body.repos, []);
  });
});
