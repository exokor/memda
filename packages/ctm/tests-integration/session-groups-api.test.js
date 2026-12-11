'use strict';

// @test-inputs: ../lib/api/session-groups.js ../lib/storage/session-group-store.js ../lib/session-group-merge.js ../lib/migrations/v74-session-groups.js ../lib/api/sessions/parts/02-functions.js ../lib/api/sessions/parts/01-functions.js ../lib/api/misc-ops.js ../lib/delete-ctm-session-saga.js ../lib/db-domain-tables.js ../lib/db-schema-source-files.js

// The HTTP API.
//
// Two halves, on purpose:
//
//   (1) A REAL booted CTM (tests/helpers/server-fixture.js, leased port, mkdtemp'd data dir). Every
//       request below travels the real HTTP gate, the real router and the real store on disk — no fetch
//       is stubbed and no handler is called directly. This half pins the wire shapes, the 400/404
//       answers, the move-through-the-API, the machine rewrite and the retired workspaces routes.
//
//   (2) The three refusals and the close/kill path, driven through the module's own handlers with
//       injected deps over an in-memory handle carrying the FIXTURE rows (a program_lanes row, a
//       live oneoff_attempts row, a worker agent_sessions row). They are here, not in the server half,
//       because a fixture row has to be written into the database the handler reads, and the server
//       fixture owns its data dir; the same module, the same refusal code, one injected handle.
//
// The close route's three deps (`closeSession` = server/parts/39-handle-kill.js#handleKillAsync, the
// same `{type:'kill'}` frame lib/api/session-cleanup.js gets; `broadcastSessionList` +
// `broadcastDataChanged`, the list broadcasts every sibling session write fires) ARE wired into the
// sessions deps bag by server/init/14.js, so a real server never answers the module's 503
// `close_unavailable` for a runnable group. The fixture spawns server.js as a CHILD process, so this
// process cannot read the child's `S._deps` and the child cannot host a live PTY session for a REAL
// kill: the "wiring" test below pins what IS observable (no "not wired" warning in the child's log,
// close-with-no-running-member is 200, and each dep resolves to a function through the module's own
// configure state), and the close/kill path itself is proven with an injected fake.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { startServer } = require('../tests/helpers/server-fixture');
const sessionGroupsApi = require('../lib/api/session-groups');

const SYNC_OFF = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
  CTM_SYNC_POLL_INTERVAL_MS: '600000',
};

let tmpRoot = '';
let home = '';
let dataDir = '';
let server = null;
let instanceId = '';

function api(method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent: false,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-groups-'));
  home = path.join(tmpRoot, 'home');
  dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  server = await startServer({
    dataDir,
    env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'ctm-session-groups', HOME: home, ...SYNC_OFF },
  });
  const manifest = await api('GET', '/api/instance/manifest');
  assert.equal(manifest.status, 200, manifest.text);
  instanceId = String(manifest.body.instanceId || '');
  assert.ok(instanceId, 'the booted server reports its own instance id');
});

after(async () => {
  if (server) {
    try { await server.stop(); } catch { /* expected: already stopped */ }
    server = null;
  }
  // `stop()` resolves on the CHILD's exit, not on an empty process GROUP: a grandchild of the booted
  // server (the spawn broker's native fallback, an owner worker's own child) can still be draining a
  // final write into `<tmpRoot>/data` when the rmdir runs, and Node's rmSync then reports ENOTEMPTY for
  // a directory it is racing rather than a cleanup that failed. maxRetries/retryDelay is rmSync's own
  // remedy for exactly that (it re-runs on ENOTEMPTY/EBUSY/EPERM with a linear backoff), so the
  // teardown is patient instead of red.
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// --- (1) the real server ------------------------------------------------------------------------

test('every route answers its documented shape on a fresh database', async () => {
  const empty = await api('GET', '/api/session-groups');
  // A non-200 carries the child's own log tail: this request is the process's first store use (the
  // one-time lazy DDL) and the wire answer alone says nothing about who held the lock.
  assert.equal(empty.status, 200, `${empty.text}\n--- child log tail ---\n${server.getLog().slice(-4000)}`);
  assert.deepEqual(empty.body, { groups: [] });

  const created = await api('POST', '/api/session-groups', {
    name: '  Alpha  ',
    members: [{ machine: '', ctmSessionId: 'sess-a' }, { machine: '', ctmSessionId: 'sess-b' }],
  });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(Object.keys(created.body).sort(), ['group', 'movedFrom', 'pinTransferredFrom']);
  assert.equal(created.body.pinTransferredFrom.length, 0, 'pin transfer is empty on a fresh create');
  assert.deepEqual(created.body.movedFrom, []);
  const group = created.body.group;
  assert.match(group.id, /^grp_[0-9a-f]{16}$/);
  assert.equal(group.name, 'Alpha');
  assert.equal(group.pinned, false);
  assert.match(group.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(group.members.map((m) => m.ctmSessionId), ['sess-a', 'sess-b']);
  assert.deepEqual(group.members.map((m) => m.position), [0, 1]);

  const listed = await api('GET', '/api/session-groups');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.groups, [group]);

  const renamed = await api('PUT', `/api/session-groups/${group.id}`, { name: 'Beta' });
  assert.equal(renamed.status, 200, renamed.text);
  assert.deepEqual(Object.keys(renamed.body), ['group']);
  assert.equal(renamed.body.group.name, 'Beta');

  const pinned = await api('PUT', `/api/session-groups/${group.id}`, { pinned: true });
  assert.equal(pinned.status, 200, pinned.text);
  assert.equal(pinned.body.group.pinned, true);
  assert.equal(pinned.body.group.name, 'Beta', 'a pinned-only PUT leaves the name register alone');

  const added = await api('POST', `/api/session-groups/${group.id}/members`, { machine: '', ctmSessionId: 'sess-c' });
  assert.equal(added.status, 200, added.text);
  assert.deepEqual(added.body.group.members.map((m) => m.ctmSessionId), ['sess-a', 'sess-b', 'sess-c']);
  assert.deepEqual(added.body.movedFrom, []);

  const left = await api('POST', '/api/session-groups/leave', { machine: '', ctmSessionId: 'sess-c' });
  assert.equal(left.status, 200, left.text);
  // The leave answer carries `repinned` — the ids a last-member leave gave the group's pin back to.
  assert.deepEqual(left.body, { groupId: group.id, deletedGroup: false, repinned: [] });

  // A member naming another machine is this replica's own row for a session it does not own: it is
  // stored verbatim and never forwarded.
  const remote = await api('POST', `/api/session-groups/${group.id}/members`, { machine: 'inst-elsewhere', ctmSessionId: 'sess-r' });
  assert.equal(remote.status, 200, remote.text);
  assert.ok(remote.body.group.members.some((m) => m.machine === 'inst-elsewhere'));

  // Close: no LOCAL live member (the fixture ids are not sessions this server runs), so nothing is
  // killed and the remote member is reported as left behind.
  const closed = await api('POST', `/api/session-groups/${group.id}/close`, {});
  assert.equal(closed.status, 200, closed.text);
  assert.deepEqual(closed.body, { closed: [], leftMembers: [{ machine: 'inst-elsewhere', ctmSessionId: 'sess-r' }], leftLanes: [] });

  const ungrouped = await api('DELETE', `/api/session-groups/${group.id}`);
  assert.equal(ungrouped.status, 200, ungrouped.text);
  assert.deepEqual(ungrouped.body, { repinned: [] });
  const gone = await api('GET', '/api/session-groups');
  assert.deepEqual(gone.body.groups, []);
});

test('the 400/404 answers and the "nothing to update"/invalid-id guards', async () => {
  const missing = 'grp_0000000000000000';
  for (const [method, pathname, body] of [
    ['PUT', `/api/session-groups/${missing}`, { name: 'x' }],
    ['DELETE', `/api/session-groups/${missing}`, undefined],
    ['POST', `/api/session-groups/${missing}/members`, { machine: '', ctmSessionId: 's' }],
    ['POST', `/api/session-groups/${missing}/close`, { closeRunning: true }],
  ]) {
    const res = await api(method, pathname, body);
    assert.equal(res.status, 404, `${method} ${pathname} -> ${res.status} ${res.text}`);
    assert.equal(res.body.error, 'group_not_found');
  }
  const badId = await api('PUT', '/api/session-groups/not-a-group-id', { name: 'x' });
  assert.equal(badId.status, 404, badId.text);

  const badName = await api('POST', '/api/session-groups', { name: '   ', members: [{ machine: '', ctmSessionId: 's' }] });
  assert.equal(badName.status, 400, badName.text);
  assert.equal(badName.body.error, 'group_name_invalid');

  const longName = await api('POST', '/api/session-groups', { name: 'x'.repeat(81), members: [{ machine: '', ctmSessionId: 's' }] });
  assert.equal(longName.status, 400, longName.text);
  assert.equal(longName.body.error, 'group_name_invalid');

  for (const members of [undefined, [], 'nope', [{ machine: '', ctmSessionId: '' }], new Array(65).fill({ machine: '', ctmSessionId: 's' })]) {
    const res = await api('POST', '/api/session-groups', { name: 'G', members });
    assert.equal(res.status, 400, `${JSON.stringify(members)} -> ${res.status} ${res.text}`);
    assert.equal(res.body.error, 'group_members_invalid');
  }

  const nothing = await api('PUT', '/api/session-groups/grp_0000000000000001', {});
  assert.equal(nothing.status, 400, nothing.text);

  const unknownMember = await api('POST', '/api/session-groups/leave', { machine: '', ctmSessionId: 'never-grouped' });
  assert.equal(unknownMember.status, 404, unknownMember.text);
  assert.equal(unknownMember.body.error, 'group_member_not_found');
});

test('creating a group with a session that is already in G1 moves it, and G1 leaves the list', async () => {
  const g1 = await api('POST', '/api/session-groups', { name: 'G1', members: [{ machine: '', ctmSessionId: 'move-1' }] });
  assert.equal(g1.status, 201, g1.text);
  const g2 = await api('POST', '/api/session-groups', {
    name: 'G2',
    members: [{ machine: '', ctmSessionId: 'move-2' }, { machine: '', ctmSessionId: 'move-1' }],
  });
  assert.equal(g2.status, 201, g2.text);
  assert.deepEqual(g2.body.movedFrom, [g1.body.group.id], 'movedFrom names the group it left');
  assert.deepEqual(g2.body.group.members.map((m) => m.ctmSessionId), ['move-2', 'move-1']);
  const listed = await api('GET', '/api/session-groups');
  assert.deepEqual(listed.body.groups.map((g) => g.name).sort(), ['G2'], 'G1 had one member and is tombstoned');

  // …and the same move through the member route on an existing group.
  const g3 = await api('POST', '/api/session-groups', { name: 'G3', members: [{ machine: '', ctmSessionId: 'move-3' }] });
  const joined = await api('POST', `/api/session-groups/${g3.body.group.id}/members`, { machine: '', ctmSessionId: 'move-2' });
  assert.equal(joined.status, 200, joined.text);
  assert.deepEqual(joined.body.movedFrom, [g2.body.group.id]);
  const afterJoins = await api('GET', '/api/session-groups');
  // move-2 left G2, but G2 still holds move-1, so G2 stays live — only a group left with NO member is
  // tombstoned, which is what happened to G1 above.
  assert.deepEqual(afterJoins.body.groups.map((g) => g.name).sort(), ['G2', 'G3']);
  assert.deepEqual(
    afterJoins.body.groups.find((g) => g.id === g2.body.group.id).members.map((m) => m.ctmSessionId),
    ['move-1'],
  );
  for (const group of afterJoins.body.groups) {
    await api('DELETE', `/api/session-groups/${group.id}`);
  }
});

test('a member sent with machine:"" is stored under THIS server\'s instance id', async () => {
  const created = await api('POST', '/api/session-groups', {
    name: 'Local',
    members: [{ machine: '', ctmSessionId: 'local-1' }, { ctmSessionId: 'local-2' }],
  });
  assert.equal(created.status, 201, created.text);
  for (const member of created.body.group.members) {
    assert.equal(member.machine, instanceId, 'the absolute instance id, never the empty shorthand');
  }
  const reread = await api('GET', '/api/session-groups');
  const row = reread.body.groups.find((g) => g.id === created.body.group.id);
  assert.deepEqual(row.members.map((m) => m.machine), [instanceId, instanceId]);
  await api('DELETE', `/api/session-groups/${created.body.group.id}`);
});

test('the dormant workspaces routes answer nothing at all', async () => {
  assert.equal((await api('GET', '/api/workspaces')).status, 404);
  assert.equal((await api('POST', '/api/workspaces', { name: 'x' })).status, 404);
  assert.equal((await api('PUT', '/api/workspaces/ws-1', { name: 'x' })).status, 404);
  assert.equal((await api('POST', '/api/workspaces/ws-1/sessions', { sessionId: 's' })).status, 404);
  assert.equal((await api('DELETE', '/api/workspaces/ws-1/sessions/s', undefined)).status, 404);
  assert.equal((await api('DELETE', '/api/workspaces/ws-1', undefined)).status, 404);
});

test('the real server wires the four deps session-groups reads — a write warns "not wired" never, close-with-no-running-member is 200', async () => {
  // No `configure()` here: every request below travels the REAL gate/router/handlers of the fixture
  // child, so the session deps bag is exactly what server/init/14.js built at boot.
  const logBefore = server.getLog();
  const created = await api('POST', '/api/session-groups', {
    name: 'Wired',
    members: [{ machine: '', ctmSessionId: 'wired-1' }],
  });
  assert.equal(created.status, 201, created.text);
  const groupId = created.body.group.id;

  // 200, not the module's 503 `close_unavailable`: the group has no LOCAL running member, so nothing is
  // refused and nothing is killed, and the body is the documented empty one.
  const closed = await api('POST', `/api/session-groups/${groupId}/close`, {});
  assert.equal(closed.status, 200, closed.text);
  assert.deepEqual(closed.body, { closed: [], leftMembers: [], leftLanes: [] });

  await api('DELETE', `/api/session-groups/${groupId}`);

  // (a) The child process's OWN stderr/stdout: an unwired broadcast warns exactly once
  //     ("[session-groups] broadcastSessionList is not wired…"). A wired server writes no such line.
  const warnings = server.getLog()
    .slice(logBefore.length)
    .split('\n')
    .filter((line) => line.includes('[session-groups]') && line.includes('not wired'));
  assert.deepEqual(warnings, [], 'a group write must not report an unwired dep');

  // (b) The fixture spawns server.js as a CHILD process, so this process cannot read the child's
  //     `S._deps`, and it cannot host a live PTY session for a REAL kill (the injected-handle tests
  //     below prove that path). What is left to pin here is the module's configure state: the sessions
  //     API module lib/api/sessions/parts/01-functions.js writes the dep bag lib/api/session-groups.js
  //     reads, so drive its `configure()` with the EXACT production bindings server/init/14.js passes
  //     and prove every name resolves to a function. The pin transfer added `invalidateStarredIdsCache`
  //     (the pin transfer's Recent-starred cache bust) to that same bag.
  const phandleKill = require('../server/parts/39-handle-kill');
  const heartbeatToken = require('../server/parts/46-heartbeat-token');
  const sessionPayload = require('../server/parts/44-session-payload');
  const scheduleRecent = require('../server/parts/17-schedule-recent');
  const sessionsApi = require('../lib/api/sessions/parts/01-functions');
  const sessionsState = require('../lib/api/sessions/state');
  const savedDeps = sessionsState._deps;
  sessionsApi.configure({
    closeSession: phandleKill.handleKillAsync,
    broadcastSessionList: heartbeatToken.broadcastSessionList,
    broadcastDataChanged: sessionPayload.broadcastDataChanged,
    // The same cache bust apiSessionStar fires, so a group join that clears a member's
    // Recent star does not leave the sibling Recent list showing it as starred until the TTL.
    invalidateStarredIdsCache: scheduleRecent._invalidateStarredIdsCache,
  });
  try {
    for (const name of ['closeSession', 'broadcastSessionList', 'broadcastDataChanged', 'invalidateStarredIdsCache']) {
      assert.equal(typeof sessionsState._deps[name], 'function',
        `${name} must be a function on the modules server/init/14.js binds it from`);
    }
  } finally {
    sessionsState._deps = savedDeps; // never leak a configured bag into a sibling test
  }
});

// --- (2) refusals and the close/kill path, over an injected handle ------------------------------

/**
 * An in-memory core handle carrying ONLY the fixture tables the refusal readers ask about, plus the
 * session-group DDL the store ensures. Mirrors the real columns (see lib/oneoff/ledger.js's
 * `oneoff_attempts` DDL and db/parts/25-get-session-3.js's agent_sessions read).
 */
function openFixtureDb({ lane = null, oneoff = null, child = null } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS program_lanes (id TEXT PRIMARY KEY, program_id TEXT, ctm_session_id TEXT, slug TEXT);
    CREATE TABLE IF NOT EXISTS agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, agent_role TEXT, parent_agent_session_id TEXT);
    CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS instance_identity (instance_id TEXT, created_at TEXT);
  `);
  db.prepare("INSERT INTO instance_identity (instance_id, created_at) VALUES ('inst-fixture', '2026-11-17T00:00:00.000Z')").run();
  if (lane) db.prepare('INSERT INTO program_lanes (id, program_id, ctm_session_id, slug) VALUES (?,?,?,?)').run('lane-1', 'prog-1', lane, 'lane-one');
  if (child) {
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, agent_role, parent_agent_session_id) VALUES (?,?,?,?)')
      .run('agent-1', child.sessionId, child.agentRole || '', child.parentAgentSessionId || '');
  }
  if (oneoff) db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(oneoff);
  return db;
}

/** Drive one handler with injected deps: the body, the response capture and the writes are all here. */
function harness({
  db,
  body = {},
  closeSession = null,
  getSession = () => null,
  live = [],
  oneoffLive = [],
  starred = null,
  invalidateStarredIdsCache = null,
} = {}) {
  const sent = [];
  const broadcasts = [];
  const lifecycle = [];
  let currentBody = body;
  // The legacy `ui_pinned_sessions` mirror the star route reads and writes
  // (server/parts/23-load-messages.js#apiSessionStar). A plain Map: the fixture handle carries no settings
  // table and the pin-transfer reader only ever asks for this one pref. `starred` seeds it; the transfer's
  // own `setSetting` write lands back here.
  const settings = new Map();
  if (starred) settings.set('ui_pinned_sessions', JSON.stringify(starred));
  sessionGroupsApi._reset(); // a harness is one configuration; deps never leak from the previous case
  sessionGroupsApi.configure({
    dbModule: {
      getDomainDb: () => db,
      flushWal: () => {},
      getSetting: (key, fallback) => (settings.has(String(key)) ? JSON.parse(settings.get(String(key))) : fallback),
      setSetting: (key, value) => { settings.set(String(key), JSON.stringify(value)); },
      // The two owner mutations the pin transfer clears a member's own pin through; the fixture
      // handle has no startup_tasks/ctm_sessions star columns, and this test is about the cache bust.
      setSessionStar: () => {},
      // Every lifecycle-pin write the handlers make is recorded, so a repin is observable.
      updateStartupTaskLifecycle: (id, patch) => { lifecycle.push({ id, patch }); return 0; },
    },
    instanceId: 'inst-fixture',
    readJsonRequestBody: async () => currentBody,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); return undefined; },
    getSession: (id) => (getSession(id) || (live.includes(id) ? { id } : null)),
    oneOffAttemptOf: (id) => (oneoffLive.includes(id) ? { state: 'running' } : null),
    broadcastSessionList: (...args) => broadcasts.push(['list', ...args]),
    broadcastDataChanged: (...args) => broadcasts.push(['data', ...args]),
    ...(closeSession ? { closeSession } : {}),
    ...(invalidateStarredIdsCache ? { invalidateStarredIdsCache } : {}),
  });
  return {
    sent,
    broadcasts,
    lifecycle,
    last: () => sent[sent.length - 1],
    // A call may carry its own body (a route like `leave` reads a member, not the create payload).
    call: (name, params = {}, nextBody) => {
      if (nextBody !== undefined) currentBody = nextBody;
      return sessionGroupsApi._handlers[name]({}, {}, null, params);
    },
  };
}

/**
 * A core handle whose write-lock refusal lands on `exec` — the store's one-time lazy DDL
 * (lib/migrations/v74-session-groups.js:66). `always:false` refuses the FIRST exec and then serves the
 * real handle; `always:true` refuses every one. Mirrors the loaded-verifier failure, where a writer
 * held the cooperative main-thread lock exactly while the process's first store use ran that DDL.
 */
function busyWriteLockHandle(db, { always = false } = {}) {
  let refusals = 0;
  const handle = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop !== 'exec') return value.bind(target);
      return (...args) => {
        if (always || refusals === 0) {
          refusals += 1;
          const error = new Error('SQLite write lock busy: simulated holder mid-write');
          error.code = 'SQLITE_WRITE_LOCK_BUSY';
          throw error;
        }
        return value.apply(target, args);
      };
    },
  });
  return { handle, refusals: () => refusals };
}

// Follow-up: the first store use of a process runs that lazy DDL, a cooperative
// WRITE under a fail-fast main-thread lock, so a holder mid-write made the first GET answer 503
// `{"error":"unavailable"}`. The read path replays a transient refusal; a persistent one still 503s.
test('a first list() refused by the write lock is replayed to 200, and a persistent refusal is still a bounded 503', async () => {
  const once = busyWriteLockHandle(openFixtureDb());
  const h1 = harness({ db: once.handle });
  await h1.call('handleList');
  assert.equal(h1.last().status, 200, JSON.stringify(h1.last()));
  assert.deepEqual(h1.last().payload, { groups: [] });
  assert.equal(once.refusals(), 1, 'one refusal, then the replay served the read');

  const always = busyWriteLockHandle(openFixtureDb(), { always: true });
  const h2 = harness({ db: always.handle });
  await h2.call('handleList');
  assert.equal(h2.last().status, 503, JSON.stringify(h2.last()));
  assert.deepEqual(h2.last().payload, { error: 'unavailable' });
  assert.equal(always.refusals(), 7, 'bounded: 1 attempt + 6 replays, never an unbounded wait');
});

test('a program EM is accepted; a lane, a live one-off and a worker row are refused with ctmSessionId', async () => {
  const db = openFixtureDb({ lane: 'sess-lane', oneoff: 'sess-oneoff', child: { sessionId: 'sess-worker', agentRole: 'worker' } });
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, agent_role, parent_agent_session_id) VALUES (?,?,?,?)')
    .run('agent-2', 'sess-child', '', 'parent-1');
  // The program EM is NOT a lane row: its session is the unit a client groups.
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, agent_role, parent_agent_session_id) VALUES (?,?,?,?)')
    .run('agent-em', 'sess-em', '', '');

  const cases = [
    ['sess-lane', 'group_member_is_lane'],
    ['sess-oneoff', 'group_member_is_oneoff'],
    ['sess-worker', 'group_member_is_child'],
    ['sess-child', 'group_member_is_child'],
  ];
  for (const [sessionId, code] of cases) {
    const h2 = harness({ db, oneoffLive: ['sess-oneoff'], body: { name: 'G', members: [{ machine: 'inst-fixture', ctmSessionId: sessionId }] } });
    await h2.call('handleCreate', '1');
    assert.equal(h2.last().status, 409, `${sessionId}: ${JSON.stringify(h2.last())}`);
    assert.equal(h2.last().payload.error, code);
    assert.equal(h2.last().payload.ctmSessionId, sessionId, 'the refusal names the session');
    assert.equal(h2.broadcasts.length, 0, 'a refused write broadcasts nothing');
  }

  // The EM and a plain root session are accepted and written.
  for (const sessionId of ['sess-em', 'sess-root']) {
    const h3 = harness({ db, body: { name: `G-${sessionId}`, members: [{ machine: 'inst-fixture', ctmSessionId: sessionId }] } });
    await h3.call('handleCreate', '1');
    assert.equal(h3.last().status, 201, `${sessionId} is accepted: ${JSON.stringify(h3.last())}`);
    assert.equal(h3.last().payload.group.members[0].ctmSessionId, sessionId);
    assert.deepEqual(h3.broadcasts[0], ['list', true, { reason: 'session-group' }], 'a successful write broadcasts the list');
    assert.deepEqual(h3.broadcasts[1], ['data', 'session-groups', 'changed', h3.last().payload.group.id]);
    await h3.call('handleDelete', { 1: h3.last().payload.group.id });
  }
});

test('the same three refusals come back from the member route, and a remote machine is never checked', async () => {
  const db = openFixtureDb({ lane: 'sess-lane', oneoff: 'sess-oneoff', child: { sessionId: 'sess-worker', agentRole: 'worker' } });
  const created = harness({ db, body: { name: 'G', members: [{ machine: 'inst-fixture', ctmSessionId: 'sess-root' }] } });
  await created.call('handleCreate', '1');
  const groupId = created.last().payload.group.id;

  for (const [sessionId, code] of [['sess-lane', 'group_member_is_lane'], ['sess-oneoff', 'group_member_is_oneoff'], ['sess-worker', 'group_member_is_child']]) {
    const h = harness({ db, oneoffLive: ['sess-oneoff'], body: { machine: 'inst-fixture', ctmSessionId: sessionId } });
    await h.call('handleAddMember', { 1: groupId });
    assert.equal(h.last().status, 409, `${sessionId}: ${JSON.stringify(h.last())}`);
    assert.equal(h.last().payload.error, code);
  }
  // A member for ANOTHER machine is stored, not refused: this replica cannot read that machine's rows.
  const remote = harness({ db, body: { machine: 'inst-elsewhere', ctmSessionId: 'sess-lane' } });
  await remote.call('handleAddMember', { 1: groupId });
  assert.equal(remote.last().status, 200, JSON.stringify(remote.last()));
  assert.ok(remote.last().payload.group.members.some((m) => m.machine === 'inst-elsewhere' && m.ctmSessionId === 'sess-lane'));
});

test('close: 409 group_members_running unless closeRunning, then each LOCAL live member is closed once', async () => {
  const db = openFixtureDb();
  const created = harness({
    db,
    body: { name: 'G', members: [{ machine: 'inst-fixture', ctmSessionId: 'live-1' }, { machine: 'inst-fixture', ctmSessionId: 'dead-1' }, { machine: 'inst-elsewhere', ctmSessionId: 'remote-1' }] },
  });
  await created.call('handleCreate', '1');
  const groupId = created.last().payload.group.id;

  const live = new Set(['live-1']);
  const killed = [];
  const getSession = (id) => (live.has(id) ? { id } : null);
  // The fake stands in for server/parts/39-handle-kill.js#handleKillAsync: it takes the `{type:'kill'}`
  // FRAME plus the third `opts` argument (this route's static close source), and a real close drops
  // the session out of the live map — which is what makes `_isLive` false.
  const closeSession = async (ws, msg, opts) => { killed.push({ ws, msg, opts }); live.delete(msg.id); };

  const refused = harness({ db, body: {}, closeSession, getSession });
  await refused.call('handleClose', { 1: groupId });
  assert.equal(refused.last().status, 409, JSON.stringify(refused.last()));
  assert.deepEqual(refused.last().payload, { error: 'group_members_running', running: ['live-1'] });
  assert.deepEqual(killed, [], 'a refusal kills nothing');

  const closed = harness({ db, body: { closeRunning: true }, closeSession, getSession });
  await closed.call('handleClose', { 1: groupId });
  assert.equal(closed.last().status, 200, JSON.stringify(closed.last()));
  assert.deepEqual(closed.last().payload.closed, ['live-1'], 'only the local live member is closed');
  assert.deepEqual(closed.last().payload.leftMembers, [{ machine: 'inst-elsewhere', ctmSessionId: 'remote-1' }], 'close fans out to every member');
  assert.deepEqual(closed.last().payload.leftLanes, [], 'the member the close took out is not reported as left');
  assert.deepEqual(killed, [{
    ws: null,
    msg: { type: 'kill', id: 'live-1', reason: 'session-group-close', closeRunningLanes: true },
    opts: { source: 'api-session-group-close' },
  }], 'the ordinary frame a × sends — with closeRunningLanes riding it, and this route as the close source');

  // A group with no local live member closes straight away — nothing to refuse and nothing to kill.
  const empty = harness({ db, body: { name: 'E', members: [{ machine: 'inst-fixture', ctmSessionId: 'dead-2' }] }, closeSession, getSession });
  await empty.call('handleCreate', '1');
  const emptyGroupId = empty.last().payload.group.id;
  await empty.call('handleClose', { 1: emptyGroupId });
  assert.equal(empty.last().status, 200, JSON.stringify(empty.last()));
  assert.deepEqual(empty.last().payload, { closed: [], leftMembers: [], leftLanes: [] });

  // Unwired: the route says so instead of pretending it closed anything.
  live.add('live-1'); // the member the `closed` case took out, live again for this configuration
  const unwired = harness({ db, body: { closeRunning: true }, getSession });
  await unwired.call('handleClose', { 1: groupId });
  assert.equal(unwired.last().status, 503, JSON.stringify(unwired.last()));
  assert.equal(unwired.last().payload.error, 'close_unavailable');
});

test('close reports what it did when a kill fails halfway', async () => {
  const db = openFixtureDb();
  const created = harness({
    db,
    body: { name: 'G', members: [{ machine: 'inst-fixture', ctmSessionId: 'live-1' }, { machine: 'inst-fixture', ctmSessionId: 'live-2' }] },
  });
  await created.call('handleCreate', '1');
  const groupId = created.last().payload.group.id;
  let calls = 0;
  const closeSession = async () => {
    calls += 1;
    if (calls === 2) throw new Error('teardown exploded');
  };
  const h = harness({ db, body: { closeRunning: true }, closeSession, live: ['live-1', 'live-2'] });
  await h.call('handleClose', { 1: groupId });
  assert.equal(h.last().status, 500, JSON.stringify(h.last()));
  assert.equal(h.last().payload.error, 'close_failed');
  assert.equal(h.last().payload.ctmSessionId, 'live-2');
  assert.deepEqual(h.last().payload.closed, ['live-1'], 'the answer names the one that did close');
});

test('closeRunning rides the kill frame as closeRunningLanes, so a program EM closes as a unit', async () => {
  const db = openFixtureDb();
  const created = harness({
    db,
    body: {
      name: 'Program',
      members: [
        { machine: 'inst-fixture', ctmSessionId: 'em-1' },
        { machine: 'inst-fixture', ctmSessionId: 'lane-1' },
        { machine: 'inst-fixture', ctmSessionId: 'lane-2' },
        { machine: 'inst-elsewhere', ctmSessionId: 'remote-lane' },
      ],
    },
  });
  await created.call('handleCreate', '1');
  const groupId = created.last().payload.group.id;

  const live = new Set(['em-1', 'lane-1', 'lane-2']);
  const getSession = (id) => (live.has(id) ? { id } : null);
  const frames = [];
  // The EM's close cascades (its running lanes first, the EM last) and one lane stays running — the
  // lane this replica can neither close nor claim to have closed.
  const closeSession = async (ws, msg, opts) => {
    frames.push({ ws, msg, opts });
    if (msg.id !== 'em-1') return;
    live.delete('em-1');
    live.delete('lane-1');
  };
  const h = harness({ db, body: { closeRunning: true }, closeSession, getSession });
  await h.call('handleClose', { 1: groupId });

  assert.equal(h.last().status, 200, JSON.stringify(h.last()));
  // The two lists are DISJOINT: `closed` names the members the teardown actually took out, and
  // `lane-2` — still up after its frame — is named in `leftLanes` only, never claimed closed.
  assert.deepEqual(h.last().payload.closed, ['em-1', 'lane-1'], 'the members the close took out');
  assert.deepEqual(frames.map((f) => f.msg.type), ['kill', 'kill', 'kill']);
  assert.deepEqual(frames.map((f) => f.msg.closeRunningLanes), [true, true, true], 'the program closes as a unit, never lane by lane');
  assert.deepEqual(frames.map((f) => f.ws), [null, null, null], 'a non-socket caller has nobody to answer');
  assert.deepEqual(frames.map((f) => f.opts), [
    { source: 'api-session-group-close' }, { source: 'api-session-group-close' }, { source: 'api-session-group-close' },
  ], 'every frame this route sends carries its static close source');
  assert.deepEqual(h.last().payload.leftLanes, [{ machine: 'inst-fixture', ctmSessionId: 'lane-2' }], 'a lane left running is named');
  assert.deepEqual(h.last().payload.leftMembers, [{ machine: 'inst-elsewhere', ctmSessionId: 'remote-lane' }], 'the remote member is reached by the fan-out');
  assert.deepEqual(h.broadcasts[0], ['list', true, { reason: 'session-group' }]);
  assert.deepEqual(h.broadcasts[1], ['data', 'session-groups', 'changed', groupId]);
});

// --- (3) the pin transfer's Recent-starred cache bust --------

test('a starred join clears the member\'s star AND busts the Recent starred-id cache, as the star route does', async () => {
  const db = openFixtureDb();
  // The star route's own bust (server/parts/23-load-messages.js#apiSessionStar ->
  // server/parts/17-schedule-recent.js#_invalidateStarredIdsCache). Without it the sibling Recent list
  // (apiRecentSessions) keeps showing the just-joined member as starred until the cache TTL.
  const busts = [];
  const h = harness({
    db,
    starred: ['starred-1', 'untouched-2'],
    invalidateStarredIdsCache: () => { busts.push('bust'); },
    body: { name: 'Starred', members: [{ machine: 'inst-fixture', ctmSessionId: 'starred-1' }] },
  });
  await h.call('handleCreate', '1');

  assert.equal(h.last().status, 201, JSON.stringify(h.last()));
  assert.equal(h.last().payload.group.pinned, true, 'the joining member\'s star makes the group pinned');
  assert.deepEqual(h.last().payload.pinTransferredFrom, ['starred-1'], 'the star is the pin that moved');
  assert.equal(busts.length, 1, 'the dep the star route fires is called once, so the Recent list is never stale');
});

// --- (4) the review fixes: liveness, the bound, the pin on leave, one write ----

test('a session that is not RUNNING is not a running member — close answers 200 and names it nowhere', async () => {
  const db = openFixtureDb();
  // A CLOSED session keeps its `ctm_sessions` row (Recent Sessions lists it) but leaves the runtime
  // session map — so a row-existence liveness test calls it "running" and the route answers 409 for a
  // group whose only local member is already closed.
  db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('closed-1');
  const h = harness({
    db,
    body: { name: 'Recently closed', members: [{ machine: 'inst-fixture', ctmSessionId: 'closed-1' }] },
    closeSession: async () => { throw new Error('a session that is not running must never be closed'); },
  });
  await h.call('handleCreate', '1');
  assert.equal(h.last().status, 201, JSON.stringify(h.last()));
  const groupId = h.last().payload.group.id;

  await h.call('handleClose', { 1: groupId }, {});
  assert.equal(h.last().status, 200, JSON.stringify(h.last()));
  assert.deepEqual(h.last().payload, { closed: [], leftMembers: [], leftLanes: [] }, 'neither list names it');
  // …and the same member does NOT get a lifecycle pin handed to it by an Ungroup (an Ungroup pins LIVE members).
  await h.call('handleDelete', { 1: groupId });
  assert.equal(h.last().status, 200, JSON.stringify(h.last()));
  assert.deepEqual(h.last().payload, { repinned: [] });
});

test('a group holds at most 64 members — the 65th add is 400 group_members_invalid', async () => {
  const db = openFixtureDb();
  const h = harness({ db, body: { name: 'Crowded', members: [{ machine: '', ctmSessionId: 'm-0' }] } });
  await h.call('handleCreate', '1');
  assert.equal(h.last().status, 201, JSON.stringify(h.last()));
  const groupId = h.last().payload.group.id;

  for (let i = 1; i < 64; i += 1) {
    await h.call('handleAddMember', { 1: groupId }, { machine: '', ctmSessionId: `m-${i}` });
    assert.equal(h.last().status, 200, `member m-${i}: ${JSON.stringify(h.last())}`);
  }
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM session_group_members WHERE group_id = ?').get(groupId).n,
    64,
    '64 members are stored',
  );

  await h.call('handleAddMember', { 1: groupId }, { machine: '', ctmSessionId: 'm-64' });
  assert.equal(h.last().status, 400, JSON.stringify(h.last()));
  assert.equal(h.last().payload.error, 'group_members_invalid');
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM session_group_members WHERE group_id = ?').get(groupId).n,
    64,
    'the refused add wrote nothing',
  );
  // A member the group already holds is not a new member: the retry is not refused.
  await h.call('handleAddMember', { 1: groupId }, { machine: '', ctmSessionId: 'm-0' });
  assert.equal(h.last().status, 200, JSON.stringify(h.last()));
});

test('leaving as the LAST member of a PINNED group hands the pin back, exactly as Ungroup does', async () => {
  const db = openFixtureDb();
  const h = harness({
    db,
    live: ['pin-1'],
    body: { name: 'Pinned', members: [{ machine: 'inst-fixture', ctmSessionId: 'pin-1' }] },
  });
  await h.call('handleCreate', '1');
  const groupId = h.last().payload.group.id;
  await h.call('handleUpdate', { 1: groupId }, { pinned: true });
  assert.equal(h.last().payload.group.pinned, true, JSON.stringify(h.last()));

  await h.call('handleLeave', {}, { machine: '', ctmSessionId: 'pin-1' });
  assert.equal(h.last().status, 200, JSON.stringify(h.last()));
  assert.equal(h.last().payload.deletedGroup, true, 'the leave of the last member IS an ungroup');
  assert.deepEqual(h.last().payload.repinned, ['pin-1'], 'the group\'s pin came back to its live member');
  assert.deepEqual(
    h.lifecycle.filter((entry) => entry.patch && entry.patch.lifecyclePinned === true),
    [{ id: 'pin-1', patch: { lifecyclePinned: true } }],
    'through the pin endpoint\'s own owner mutation',
  );
});

test('a PUT carrying both name and pinned commits both registers with one store call', async () => {
  const db = openFixtureDb();
  const h = harness({ db, body: { name: 'Before', members: [{ machine: 'inst-fixture', ctmSessionId: 'both-1' }] } });
  await h.call('handleCreate', '1');
  const groupId = h.last().payload.group.id;

  let transactions = 0;
  const real = db.transaction.bind(db);
  db.transaction = (fn) => { transactions += 1; return real(fn); };

  await h.call('handleUpdate', { 1: groupId }, { name: 'After', pinned: true });
  assert.equal(h.last().status, 200, JSON.stringify(h.last()));
  assert.equal(h.last().payload.group.name, 'After');
  assert.equal(h.last().payload.group.pinned, true);
  assert.equal(transactions, 1, 'ONE BEGIN IMMEDIATE for a PUT that carries both registers');
  const stored = db.prepare('SELECT name, pinned FROM session_groups WHERE id = ?').get(groupId);
  assert.equal(stored.name, 'After');
  assert.equal(stored.pinned, 1);
});

// --- (5) the join carries the pin the owner expressed --------------
//
// The live-store incident:
// the group was made from two sessions on OTHER machines, so `transferMemberPins` found no
// LOCAL member, returned early, and the group stayed unpinned while both rows left the Pinned section.
// Every request below is the REAL server child — the same gate, router, handlers and store these cases
// are about — and each create names machines that are NOT this instance, which is exactly the case.

/** A machine id that is never this server's own, so `transferMemberPins` finds no local member. */
const REMOTE = 'inst-other-machine';

async function removeGroup(id) {
  const res = await api('DELETE', `/api/session-groups/${encodeURIComponent(id)}`);
  assert.equal(res.status, 200, res.text);
}

test('a create whose members are ALL remote keeps pinned:true, and a following GET agrees', async () => {
  const created = await api('POST', '/api/session-groups', {
    name: 'Remote shells',
    pinned: true,
    members: [{ machine: REMOTE, ctmSessionId: 'remote-1' }, { machine: REMOTE + '-b', ctmSessionId: 'remote-2' }],
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.group.pinned, true, 'the joining client\'s pin intent IS the group\'s pin');
  assert.deepEqual(created.body.pinTransferredFrom, [],
    'no local member: the transfer moved nothing, and the group pin did not come from it');

  const listed = await api('GET', '/api/session-groups');
  const row = listed.body.groups.find((g) => g.id === created.body.group.id);
  assert.ok(row, 'the group is listed');
  assert.equal(row.pinned, true, 'the store row itself carries the pin, not just the create answer');
  await removeGroup(created.body.group.id);
});

test('the same create WITHOUT `pinned` is still unpinned (no regression)', async () => {
  const created = await api('POST', '/api/session-groups', {
    name: 'Remote unpinned',
    members: [{ machine: REMOTE, ctmSessionId: 'remote-3' }, { machine: REMOTE + '-b', ctmSessionId: 'remote-4' }],
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.group.pinned, false, 'an absent `pinned` is not a pin');
  assert.deepEqual(created.body.pinTransferredFrom, []);
  await removeGroup(created.body.group.id);
});

test('adding a pinned member pins an unpinned group; anything but `true` is silent, never a 400', async () => {
  const created = await api('POST', '/api/session-groups', {
    name: 'Join carries the pin',
    members: [{ machine: REMOTE, ctmSessionId: 'join-1' }],
  });
  assert.equal(created.status, 201, created.text);
  const groupId = created.body.group.id;
  assert.equal(created.body.group.pinned, false, 'the group starts unpinned');

  // `pinned:"yes"` is not a pin and not a 400 — the join still lands.
  const ignored = await api('POST', `/api/session-groups/${groupId}/members`, { machine: REMOTE, ctmSessionId: 'join-2', pinned: 'yes' });
  assert.equal(ignored.status, 200, ignored.text);
  assert.equal(ignored.body.group.pinned, false, 'a non-boolean `pinned` is ignored, not honoured');
  assert.equal(ignored.body.group.members.some((m) => 'pinned' in m), false,
    'and it never reaches the member rows: `pinned` is the JOIN\'s intent, not a member field');

  // `pinned:true` pins the group through the add route, and the answer carries it.
  const pinned = await api('POST', `/api/session-groups/${groupId}/members`, { machine: REMOTE + '-b', ctmSessionId: 'join-3', pinned: true });
  assert.equal(pinned.status, 200, pinned.text);
  assert.equal(pinned.body.group.pinned, true, 'the join pins the group');
  assert.deepEqual(pinned.body.pinTransferredFrom, [], 'still no local member to transfer from');

  // `pinned` ABSENT on a pinned group leaves it pinned — a join never unpins.
  const stillPinned = await api('POST', `/api/session-groups/${groupId}/members`, { machine: REMOTE, ctmSessionId: 'join-4' });
  assert.equal(stillPinned.status, 200, stillPinned.text);
  assert.equal(stillPinned.body.group.pinned, true, 'an absent `pinned` never clears the group\'s pin');

  const listed = await api('GET', '/api/session-groups');
  assert.equal(listed.body.groups.find((g) => g.id === groupId).pinned, true, 'the store row agrees');
  await removeGroup(groupId);
});

test('`pinned:false` on an already-pinned group is ignored too (a join never unpins)', async () => {
  const created = await api('POST', '/api/session-groups', {
    name: 'Never unpinned by a join',
    pinned: true,
    members: [{ machine: REMOTE, ctmSessionId: 'keep-1' }],
  });
  assert.equal(created.status, 201, created.text);
  const groupId = created.body.group.id;
  const added = await api('POST', `/api/session-groups/${groupId}/members`, { machine: REMOTE, ctmSessionId: 'keep-2', pinned: false });
  assert.equal(added.status, 200, added.text);
  assert.equal(added.body.group.pinned, true, 'only the pin endpoint clears a group pin');
  await removeGroup(groupId);
});
