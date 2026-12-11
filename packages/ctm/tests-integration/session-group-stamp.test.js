'use strict';

// @test-inputs: ../lib/session-group-stamp.js ../lib/program/payload-program.js ../lib/storage/session-group-store.js
//   ../lib/session-group-merge.js ../lib/migrations/v74-session-groups.js ../lib/api/session-groups.js
//   ../lib/api/fleet.js ../lib/ws/lifecycle.js ../server/parts/26-record-lifecycle.js ../server/parts/48-api-instance.js

// The wire stamp, the two pin rules, the park protection and the owner claim.
//
//   Every session-list row a member belongs to carries `row.group` — local (no/empty `machine`)
//          and fanned-in rows alike, keyed by the ABSOLUTE instance id — and no other row carries
//          the key at all; a TL lane never draws one, even when its EM is a member.
//   A PIN of a group member is refused 409 `group_member_pin_not_supported` on BOTH doors
//          (server/parts/48-api-instance.js#apiSessionPin and lib/ws/lifecycle.js#handlePin, in its
//          error-frame shape); an UNPIN and a pin of a non-member are accepted.
//   A session that joins while lifecycle-pinned and starred moves its pin to the GROUP: group
//          `pinned:1`, the member's `lifecycle_pinned` 0 in the database AND on the live object, its id
//          gone from `ui_pinned_sessions`, and named in `pinTransferredFrom`.
//   The lifecycle view feeds `pinned:true` for a member of a PINNED group, and stops doing so the
//          moment the group is unpinned — no restart, no cache staleness.
//   Ungrouping a pinned group lifecycle-pins every local live member and names them in `repinned`.
//   `readOwnerClaims` answers `group_member` for a grouped id, which is what the one-off reaper's
//          release path reports as `skipped:owner_claimed:group_member`.
//
// Tier: integration (it requires better-sqlite3 and the real db module, so tools/tier-placement-lint.js
// places it here). The core tables are the REAL v74 DDL over an in-memory handle (the store's own ensure
// path — no `createTables()`), and the two server doors run over a fake session map with the
// worker-op/broadcast seams stubbed. The claim read is hard-wired to `require('../../db')`
// (lib/api/fleet.js#_coreHandle), so that ONE test uses the shared temp-db clone
// (tests/helpers/temp-db.js), exactly like the other readOwnerClaims tests. No port, no child process,
// no CTM service is started or touched, and no file is written inside the tree.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { ensureSessionGroups } = require('../lib/migrations/v74-session-groups');
const { groupStore, resetGroupStore, annotateGroupRows, groupPinnedFor, isGroupMember } = require('../lib/session-group-stamp');
const { annotateProgramRows } = require('../lib/program/payload-program');
const sessionGroupsApi = require('../lib/api/session-groups');
const { readOwnerClaims, buildOneOffOwnerClaim } = require('../lib/api/fleet');
const apiInstance = require('../server/parts/48-api-instance');
const handleMemda = require('../server/parts/04-handle-memda');
const runCtm = require('../server/parts/06-run-ctm');
const heartbeatToken = require('../server/parts/46-heartbeat-token');
const recordLifecycle = require('../server/parts/26-record-lifecycle');
const S = require('../server/state');
const lifecycle = require('../lib/ws/lifecycle');
const { evaluatePark } = require('../lib/session-lifecycle');
const { dispatchWs } = require('../lib/ws-router');
// Caveat: lib/api/fleet.js#_coreHandle resolves `require('../../db')` itself, so that one test
// needs a real (temp) core database — the shared clone helper the other readOwnerClaims tests use.
const dbModule = require('../db');
const { cloneDb } = require('../tests/helpers/temp-db');

const NOW = '2026-11-17T00:00:00.000Z';
const LOCAL = 'inst-local';
const PEER = 'inst-peer';

const OPEN_DBS = [];
let cloneRoot = '';

before(() => {
  cloneRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-group-stamp-'));
  cloneDb(cloneRoot);
});

after(() => {
  for (const db of OPEN_DBS) db.close();
  try { dbModule.closeDb(); } catch { /* REPORT: best-effort close of the temp core database */ }
  try { fs.rmSync(cloneRoot, { recursive: true, force: true }); } catch { /* REPORT: best-effort temp cleanup */ }
});

/**
 * The fixture core handle: the very tables the feature reads, plus the two the pin rules need
 * (`instance_identity` for the absolute id, `startup_tasks.lifecycle_pinned` for the owner's pin).
 * The session-group pair is created through the migration's own ensure, never hand-rolled DDL.
 */
function coreFixture(instanceId = LOCAL) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS instance_identity (instance_id TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS startup_tasks (ctm_session_id TEXT PRIMARY KEY, lifecycle_pinned INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, user_renamed INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
  `);
  db.prepare('INSERT INTO instance_identity (instance_id, created_at) VALUES (?, ?)').run(instanceId, NOW);
  ensureSessionGroups(db);
  return db;
}

/** The `getSetting`/`setSetting`/star pair the star route writes, over the fixture's settings table. */
function settingsSeam(db) {
  return {
    getSetting(key, fallback) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(String(key));
      if (!row) return fallback;
      try { return JSON.parse(row.value); } catch { return fallback; }
    },
    setSetting(key, value) {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(String(key), JSON.stringify(value));
    },
    updateStartupTaskLifecycle(sessionId, opts = {}) {
      if (opts.lifecyclePinned == null) return 0;
      return db.prepare('UPDATE startup_tasks SET lifecycle_pinned = ? WHERE ctm_session_id = ?')
        .run(opts.lifecyclePinned ? 1 : 0, String(sessionId)).changes;
    },
  };
}

/** A store over a fixture handle, through the module's own singleton (the one production path). */
function storeFor(db, overrides = {}) {
  return groupStore({ db, ...overrides });
}

// ── The stamp ──────────────────────────────────────────────────────────────────────────────

test('a member row carries row.group; a non-member has no key at all (absolute id)', () => {
  resetGroupStore();
  const db = coreFixture();
  const store = storeFor(db);
  const created = store.create({
    name: 'Alpha',
    members: [
      { machine: LOCAL, ctmSessionId: 's-local' },
      { machine: PEER, ctmSessionId: 's-remote' },
    ],
  });
  const rows = [
    { id: 's-local' }, // a local row: no machine key at all (the merge seam's shape)
    { ctmSessionId: 's-local', machine: '' }, // the same membership, tagged '' by mergeSessionRows
    { id: 's-remote', machine: PEER }, // a fanned-in row of the peer that owns it
    { id: 's-remote' }, // the same id, but NOT this CTM's row -> not this CTM's membership
    { id: 's-other', group: { id: 'stale' } }, // never a member: the stale key is removed, not kept
    { id: 's-local', machine: PEER }, // absolute-id rule: our membership is (LOCAL, s-local)
  ];
  assert.strictEqual(annotateGroupRows(rows, { db }), rows, 'the same array comes back');
  const stamp = { id: created.group.id, name: 'Alpha', pinned: false, position: 0, kind: 'user' };
  assert.deepEqual(rows[0].group, stamp);
  assert.deepEqual(rows[1].group, stamp, 'a local row tagged with the empty shorthand still matches');
  assert.deepEqual(rows[2].group, { ...stamp, position: 1 });
  assert.equal('group' in rows[3], false, 'a peer row for an id we hold is not our membership');
  assert.equal('group' in rows[4], false, 'a non-member carries no group key (a stale one is dropped)');
  assert.equal('group' in rows[5], false);
});

test('the stamp degrades to "no group" — no handle, an unreadable handle, empty or odd input', () => {
  resetGroupStore();
  assert.deepEqual(annotateGroupRows([], { db: null }), []);
  const stale = { id: 'stale' };
  const rows = [{ id: 'x' }, null, 'nope', { id: 'x', group: stale }];
  const throwing = { prepare() { throw new Error('no such table: session_group_members'); } };
  assert.strictEqual(annotateGroupRows(rows, { db: throwing }), rows, 'an unreadable store is a no-op, not a throw');
  assert.equal('group' in rows[0], false, 'a non-member still carries no key');
  // deps that NAME a world with no handle never fall through to the production database: the pass is a
  // no-op, so even the caller's own stale object is left exactly as it was (a real handle removes it —
  // see the test above). The spy is the proof that `require('../db')` was never reached.
  const spy = productionDbSpy();
  try {
    assert.strictEqual(annotateGroupRows(rows, { db: null }), rows);
  } finally {
    spy.restore();
  }
  assert.equal(spy.calls(), 0, 'the production db module was never asked for a handle');
  assert.strictEqual(rows[3].group, stale);
});

/** Counts the production db module's handle reads (`lib/session-group-stamp.js#_productionDbModule`). */
function productionDbSpy() {
  const saved = { getDomainDb: dbModule.getDomainDb, getDb: dbModule.getDb };
  let calls = 0;
  dbModule.getDomainDb = (...args) => { calls += 1; return saved.getDomainDb.apply(dbModule, args); };
  dbModule.getDb = (...args) => { calls += 1; return saved.getDb.apply(dbModule, args); };
  return {
    calls: () => calls,
    restore() {
      dbModule.getDomainDb = saved.getDomainDb;
      dbModule.getDb = saved.getDb;
    },
  };
}

test('annotateProgramRows carries the group stamp — no wire site needs a call of its own', () => {
  resetGroupStore();
  const db = coreFixture();
  const store = storeFor(db);
  const created = store.create({ name: 'G', members: [{ machine: LOCAL, ctmSessionId: 'em-1' }] });
  const rows = [
    { sessionId: 'em-1' }, // a program EM that is a group member
    { id: 'lane-1', parentAgentSessionId: 'em-1' }, // its TL lane: never a member
    { id: 'plain-1' },
  ];
  assert.strictEqual(annotateProgramRows(rows, { db }), rows);
  assert.deepEqual(rows[0].group, { id: created.group.id, name: 'G', pinned: false, position: 0, kind: 'user' });
  assert.equal('group' in rows[1], false, 'a lane row never inherits its EM\'s group');
  assert.equal('group' in rows[2], false);
  assert.equal('program' in rows[0], true, 'the program pass still runs on the same rows');
});

// ── The pin refusal, both doors ────────────────────────────────────────────────────────────

const MEMBER = 'sess-member-0001';
const PLAIN = 'sess-plain-0002';

/** The fixture world server/parts/48-api-instance.js#apiSessionPin runs in (the lane-pin precedent). */
function installServerWorld(db) {
  const calls = [];
  const saved = {
    sessions: S.sessions,
    dbModule: S.dbModule,
    projectionCache: S._sessionOwnershipProjectionCache,
    projectionTtl: S._SESSION_OWNERSHIP_PROJECTION_TTL_MS,
    readJson: handleMemda.readJsonRequestBody,
    sendJson: handleMemda.sendJsonResponse,
    workerOp: runCtm._runCtmDbWorkerOp,
    broadcast: heartbeatToken.broadcastSessionList,
  };
  S.sessions = new Map([MEMBER, PLAIN].map((id) => [id, { id, type: 'claude', clients: [] }]));
  S.dbModule = { getDomainDb: () => db };
  // The ownership door is an internal call that cannot be stubbed from here: an EMPTY projection cache
  // is exactly "this CTM has no ownership row for the session", so the pin path runs.
  S._sessionOwnershipProjectionCache = new Map();
  S._SESSION_OWNERSHIP_PROJECTION_TTL_MS = 30_000;
  handleMemda.readJsonRequestBody = async (req) => (req && req._testBody) || {};
  handleMemda.sendJsonResponse = (res, status, payload) => { res.statusCode = status; res.body = payload; };
  runCtm._runCtmDbWorkerOp = async (op, args) => { calls.push([op, args]); return { ok: true }; };
  heartbeatToken.broadcastSessionList = () => {};
  return { ...saved, calls };
}

function restoreServerWorld(saved) {
  S.sessions = saved.sessions;
  S.dbModule = saved.dbModule;
  S._sessionOwnershipProjectionCache = saved.projectionCache;
  S._SESSION_OWNERSHIP_PROJECTION_TTL_MS = saved.projectionTtl;
  handleMemda.readJsonRequestBody = saved.readJson;
  handleMemda.sendJsonResponse = saved.sendJson;
  runCtm._runCtmDbWorkerOp = saved.workerOp;
  heartbeatToken.broadcastSessionList = saved.broadcast;
}

/** One POST /api/sessions/:id/pin through the REAL apiSessionPin, over the world above. */
async function postPin(db, sessionId, body) {
  const res = {};
  const saved = installServerWorld(db);
  try {
    await apiInstance.apiSessionPin({ _testBody: body }, res, sessionId);
    return { status: res.statusCode, body: res.body, calls: saved.calls, session: S.sessions.get(sessionId) };
  } finally {
    restoreServerWorld(saved);
  }
}

test('HTTP — a PIN of a group member is refused 409 group_member_pin_not_supported, unpin is not', async () => {
  resetGroupStore();
  const db = coreFixture();
  storeFor(db).create({ name: 'G', members: [{ machine: LOCAL, ctmSessionId: MEMBER }] });

  const refused = await postPin(db, MEMBER, { pinned: true });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.deepEqual(refused.body, { ok: false, error: 'group_member_pin_not_supported' });
  assert.deepEqual(refused.calls, [], 'the refusal never reaches the startup-task write');
  assert.equal(refused.session._lifecyclePinned, undefined, 'a refused pin never stamps the session');

  // a pin with no explicit flag IS a pin (body.pinned !== false)
  assert.equal((await postPin(db, MEMBER, {})).status, 409);

  const unpin = await postPin(db, MEMBER, { pinned: false });
  assert.equal(unpin.status, 200, JSON.stringify(unpin.body));
  assert.deepEqual(unpin.body, { ok: true, sessionId: MEMBER, pinned: false });
  assert.equal(unpin.calls.length, 1, 'the unpin writes the lifecycle flag exactly once');

  const plain = await postPin(db, PLAIN, { pinned: true });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(plain.session._lifecyclePinned, true, 'a non-member still pins normally');
});

let registered = false;
function pinDeps(overrides = {}) {
  return {
    sessionOwnerDecision: () => ({ ok: true }),
    ownerDecisionInvalidRequest: () => false,
    emitOwnerMismatchDiagnostic: () => {},
    persistSessionLifecycle: () => {},
    broadcastSessionList: () => {},
    ...overrides,
  };
}

async function sendPin(sessionId, pinned, deps) {
  lifecycle.configure(deps);
  if (!registered) { lifecycle.register(); registered = true; }
  const sent = [];
  const sessions = new Map([[sessionId, { id: sessionId, clients: [] }]]);
  const persist = [];
  const ctx = {
    ws: { readyState: 1, clientId: 'c1' },
    getSession: (id) => sessions.get(String(id)) || null,
    send: (raw) => { sent.push(JSON.parse(raw)); },
  };
  await dispatchWs(ctx, { type: 'pin', id: sessionId, pinned });
  persist.push(sessions.get(sessionId)._lifecyclePinned);
  return { sent, session: sessions.get(sessionId), pinned: persist[0] };
}

test('WS — the same code in the pin error frame, and unpin is never refused', async () => {
  const { sent, session } = await sendPin(MEMBER, true, pinDeps({ isGroupMemberOf: (id) => id === MEMBER }));
  assert.deepEqual(sent, [{ type: 'session-lifecycle-result', action: 'pin', id: MEMBER, ok: false, error: 'group_member_pin_not_supported' }]);
  assert.equal(session._lifecyclePinned, undefined, 'a refused pin never stamps the session');

  const unpin = await sendPin(MEMBER, false, pinDeps({ isGroupMemberOf: (id) => id === MEMBER }));
  assert.deepEqual(unpin.sent, [{ type: 'session-lifecycle-result', action: 'pin', id: MEMBER, ok: true, pinned: false }]);
  assert.equal(unpin.session._lifecyclePinned, false);

  const plain = await sendPin(PLAIN, true, pinDeps({ isGroupMemberOf: () => false }));
  assert.deepEqual(plain.sent, [{ type: 'session-lifecycle-result', action: 'pin', id: PLAIN, ok: true, pinned: true }]);
  assert.equal(plain.session._lifecyclePinned, true);
});

test('the production group reader answers from the store, one Map lookup', () => {
  resetGroupStore();
  const db = coreFixture();
  const store = storeFor(db);
  store.create({ name: 'G', members: [{ machine: LOCAL, ctmSessionId: MEMBER }, { machine: PEER, ctmSessionId: 's-remote' }] });
  assert.equal(isGroupMember(MEMBER, { db }), true, 'a bare local id resolves with this CTM\'s instance id');
  assert.equal(isGroupMember({ id: MEMBER }, { db }), true, 'a session object works too');
  assert.equal(isGroupMember(PLAIN, { db }), false);
  assert.equal(isGroupMember('', { db }), false);
  assert.equal(isGroupMember(MEMBER, { db: null }), false, 'no handle is never a membership');
});

// ── The two HTTP pin rules ───────────────────────────────────────────────────────────

/** Drive one handler with injected deps, over the fixture handle (the shared harness, trimmed). */
function harness({ db, body = {}, getSession = () => null }) {
  const sent = [];
  const broadcasts = [];
  sessionGroupsApi._reset();
  sessionGroupsApi.configure({
    dbModule: { getDomainDb: () => db, flushWal: () => {}, ...settingsSeam(db) },
    instanceId: LOCAL,
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); return undefined; },
    getSession,
    broadcastSessionList: (...args) => broadcasts.push(['list', ...args]),
    broadcastDataChanged: (...args) => broadcasts.push(['data', ...args]),
  });
  return {
    sent,
    broadcasts,
    last: () => sent[sent.length - 1],
    call: (name, params = {}) => sessionGroupsApi._handlers[name]({}, {}, null, params),
  };
}

test('a joining member that is lifecycle-pinned AND starred moves its pin to the group', async () => {
  resetGroupStore();
  const db = coreFixture();
  const seam = settingsSeam(db);
  const JOIN = 'join-1';
  db.prepare('INSERT INTO startup_tasks (ctm_session_id, lifecycle_pinned) VALUES (?, 1)').run(JOIN);
  seam.setSetting('ui_pinned_sessions', [JOIN, 'untouched-other']);
  const sessions = new Map([[JOIN, { id: JOIN, _lifecyclePinned: true }]]);

  const h = harness({ db, body: { name: 'G', members: [{ machine: '', ctmSessionId: JOIN }] }, getSession: (id) => sessions.get(id) || null });
  await h.call('handleCreate', '1');

  assert.equal(h.last().status, 201, JSON.stringify(h.last()));
  assert.equal(h.last().payload.group.pinned, true, 'the group is pinned');
  assert.deepEqual(h.last().payload.pinTransferredFrom, [JOIN], 'the response names the id whose pin moved');
  assert.equal(sessions.get(JOIN)._lifecyclePinned, false, 'the live object is cleared in memory');
  assert.equal(
    db.prepare('SELECT lifecycle_pinned AS p FROM startup_tasks WHERE ctm_session_id = ?').get(JOIN).p,
    0,
    'and the row is cleared in the database',
  );
  assert.deepEqual(seam.getSetting('ui_pinned_sessions', []), ['untouched-other'], 'the id left the pref');
  // Both frames fire exactly once, in either order: the group write's own reason, and the pin
  // endpoint's `session-pin` for the transfer (the frame carries the whole list, so order is cosmetic).
  const reasons = h.broadcasts
    .filter((entry) => entry[0] === 'list')
    .map((entry) => entry[2] && entry[2].reason)
    .sort();
  assert.deepEqual(reasons, ['session-group', 'session-pin']);

  // The join route runs the same rule.
  const JOIN2 = 'join-2';
  db.prepare('INSERT INTO startup_tasks (ctm_session_id, lifecycle_pinned) VALUES (?, 1)').run(JOIN2);
  const added = harness({ db, body: { machine: LOCAL, ctmSessionId: JOIN2 }, getSession: () => null });
  await added.call('handleAddMember', { 1: h.last().payload.group.id });
  assert.equal(added.last().status, 200, JSON.stringify(added.last()));
  assert.equal(added.last().payload.group.pinned, true);
  assert.deepEqual(added.last().payload.pinTransferredFrom, [JOIN2]);
});

test('an un-pinned, un-starred join moves nothing and never writes the pref', async () => {
  resetGroupStore();
  const db = coreFixture();
  db.prepare('INSERT INTO startup_tasks (ctm_session_id, lifecycle_pinned) VALUES (?, 0)').run('calm-1');
  const h = harness({ db, body: { name: 'G', members: [{ machine: LOCAL, ctmSessionId: 'calm-1' }] } });
  await h.call('handleCreate', '1');
  assert.equal(h.last().status, 201, JSON.stringify(h.last()));
  assert.equal(h.last().payload.group.pinned, false);
  assert.deepEqual(h.last().payload.pinTransferredFrom, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM settings WHERE key = ?').get('ui_pinned_sessions').n, 0);
});

test('ungrouping a pinned group lifecycle-pins every local live member', async () => {
  resetGroupStore();
  const db = coreFixture();
  // `updateStartupTaskLifecycle` UPDATEs (it never inserts — db/parts/20-update-startup.js), so the rows
  // a real session always has must exist here for the re-pin to be observable.
  for (const id of ['live-1', 'live-2']) {
    db.prepare('INSERT INTO startup_tasks (ctm_session_id, lifecycle_pinned) VALUES (?, 0)').run(id);
  }
  const sessions = new Map([['live-1', { id: 'live-1' }], ['live-2', { id: 'live-2' }]]);
  const getSession = (id) => sessions.get(id) || null;
  const created = harness({
    db,
    body: {
      name: 'G',
      members: [
        { machine: LOCAL, ctmSessionId: 'live-1' },
        { machine: LOCAL, ctmSessionId: 'not-live' },
        { machine: PEER, ctmSessionId: 'remote-1' },
      ],
    },
    getSession,
  });
  await created.call('handleCreate', '1');
  const groupId = created.last().payload.group.id;

  const pinned = harness({ db, body: { pinned: true }, getSession });
  await pinned.call('handleUpdate', { 1: groupId });
  assert.equal(pinned.last().payload.group.pinned, true, JSON.stringify(pinned.last()));

  const gone = harness({ db, getSession });
  await gone.call('handleDelete', { 1: groupId });
  assert.equal(gone.last().status, 200, JSON.stringify(gone.last()));
  assert.deepEqual(gone.last().payload, { repinned: ['live-1'] }, 'only the LOCAL LIVE members are re-pinned');
  assert.equal(sessions.get('live-1')._lifecyclePinned, true, 'the live object carries the pin again');
  assert.equal(
    db.prepare('SELECT lifecycle_pinned AS p FROM startup_tasks WHERE ctm_session_id = ?').get('live-1').p,
    1,
    'so does the row',
  );
  assert.equal(isGroupMember('live-1', { db }), false, 'and the group is gone');

  // An UNPINNED group repins nothing.
  const calm = harness({ db, body: { name: 'C', members: [{ machine: LOCAL, ctmSessionId: 'live-2' }] }, getSession });
  await calm.call('handleCreate', '1');
  const calmGone = harness({ db, getSession });
  await calmGone.call('handleDelete', { 1: calm.last().payload.group.id });
  assert.deepEqual(calmGone.last().payload, { repinned: [] });
  assert.equal(sessions.get('live-2')._lifecyclePinned, undefined);
});

// ── The park protection ────────────────────────────────────────────────────────────────────

test('a live member of a PINNED group is `pinned` to the park blocker, and unpinning clears it', () => {
  resetGroupStore();
  const db = coreFixture();
  const store = storeFor(db);
  const created = store.create({ name: 'G', members: [{ machine: LOCAL, ctmSessionId: MEMBER }] });
  const savedDbModule = S.dbModule;
  S.dbModule = { getDomainDb: () => db };
  const restoreState = stubLifecycleState();
  try {
    const session = { id: MEMBER, createdAt: Date.now() };
    const view = (s) => recordLifecycle._sessionLifecycleView(s, { now: Date.now(), mruIds: new Set() }).pinned;
    // The END hop: the view's `pinned` field is an INPUT to the park blocker, so drive the real
    // `evaluatePark` (lib/session-lifecycle.js) over the same view and read the protection it draws —
    // the group's pin must protect a member exactly where the owner's own pin does, and stop the moment
    // the group is unpinned (no restart, no cache staleness).
    const protections = (s) => evaluatePark(
      recordLifecycle._sessionLifecycleView(s, { now: Date.now(), mruIds: new Set() }),
      { now: Date.now(), connectedClients: 1 },
      {},
    ).protections;
    assert.equal(groupPinnedFor(session, { db }), false, 'an unpinned group protects nothing');
    assert.equal(view(session), false);
    assert.ok(!protections(session).includes('pinned'), 'and the park blocker draws no `pinned` protection');

    store.setPinned(created.group.id, true);
    assert.equal(view(session), true,
      'the group\'s pin reaches the lifecycle view with no restart and no cache staleness');
    assert.ok(protections(session).includes('pinned'),
      'and the park blocker sees it as the `pinned` protection (lib/session-lifecycle.js)');

    store.setPinned(created.group.id, false);
    assert.equal(groupPinnedFor(session, { db }), false);
    assert.equal(view(session), false);
    assert.ok(!protections(session).includes('pinned'), 'unpinning drops the protection on the very next view');

    const nonMember = { id: PLAIN, createdAt: Date.now() };
    assert.equal(view(nonMember), false);

    // The owner's own pin is untouched by the group rule — the two are ORed, never confused.
    assert.equal(view({ ...session, _lifecyclePinned: true }), true);
  } finally {
    S.dbModule = savedDbModule;
    restoreState();
  }
});

/**
 * The `S` surface `_sessionLifecycleView` (server/parts/26-record-lifecycle.js) reads — in production
 * `server/init/*.js` populates it before any view is built. Only the fields that call path touches.
 */
function stubLifecycleState() {
  const keys = ['idleNotifyState', 'autoApprovalBuffers', 'detectAgentType', 'canResumeAgent',
    'getResumeSpec', 'sessionPolicy', '_statusLedgerFor', 'restoreRuntime', '_lifecycleVisibilityGrace',
    'sessions', '_statusLedgerVerdict', '_ledgerLiveStatus', 'SessionPhase', 'wss', 'wsLifecycleApi',
    'inRestoreStorm'];
  const saved = {};
  for (const key of keys) saved[key] = S[key];
  S.idleNotifyState = new Map();
  S.autoApprovalBuffers = new Map();
  S.detectAgentType = () => 'claude';
  S.canResumeAgent = () => false;
  S.getResumeSpec = () => null;
  S.sessionPolicy = () => ({ parkable: true });
  S._statusLedgerFor = () => null;
  // The status ledger is not this test's subject: a session with no ledger draws no verdict, and the
  // live-status projection is stubbed to a constant.
  S._statusLedgerVerdict = () => null;
  S._ledgerLiveStatus = () => 'live';
  S.restoreRuntime = { restoreStartingActive: () => false };
  S._lifecycleVisibilityGrace = new Map();
  S.sessions = new Map();
  // The real classifier (server/init/03.js binds the same module), not a stub: the view's
  // `hasPendingApproval` runs the production predicate.
  S.SessionPhase = require('../public/js/session-phase');
  // No client is connected, so no socket has declared a shown tab — the real reader over an empty list.
  S.wss = { clients: new Set() };
  S.wsLifecycleApi = lifecycle;
  S.inRestoreStorm = () => false;
  return () => { for (const key of keys) S[key] = saved[key]; };
}

// ── The owner claim (real core handle — lib/api/fleet.js#_coreHandle) ──────────────────────

test('readOwnerClaims answers group_member, which the reaper reports as skipped:owner_claimed:group_member', async () => {
  const GROUPPED = 'sess-grouped-claims-1';
  const UNGROUPED = 'sess-ungrouped-claims-2';
  const core = dbModule.getDomainDb('core');
  ensureSessionGroups(core);
  // The clone's `instance_identity` table is empty (the identity is minted at boot), and its key is
  // absolute, so seed one: the claim read filters on the id, not the machine, but the store will not
  // index a membership without one.
  core.prepare('INSERT OR REPLACE INTO instance_identity (instance_id) VALUES (?)').run('inst-claims-fixture');
  const store = groupStore({ db: core });
  const localId = 'inst-claims-fixture';
  store.create({ name: 'Claims', members: [{ machine: localId, ctmSessionId: GROUPPED }] });
  // A session that LEFT keeps a tombstone row (group_id NULL) and must NOT be claimed.
  store.removeMember({ machine: localId, ctmSessionId: UNGROUPED });

  const claims = readOwnerClaims([GROUPPED, UNGROUPED]);
  assert.equal(claims.get(GROUPPED), 'group_member');
  assert.equal(claims.has(UNGROUPED), false, 'a NULL group_id is not a membership');

  assert.equal(await buildOneOffOwnerClaim()(GROUPPED), 'group_member');
  assert.equal(await buildOneOffOwnerClaim()(UNGROUPED), '');
});

// ── Follow-up: the group claim is THIS machine's rows only ──────────────────────
//
// `session_group_members` is keyed `(machine, ctm_session_id)` and, since replication, the store
// holds OTHER machines' rows too. The claim read must restrict itself to the rows THIS box wrote — a
// local session id that merely matches a foreign row's id is not this box's membership — while an
// unresolvable local id must keep the pre-change answer (SAFETY: a grouped session never LOSES its
// claim). These two tests sit beside the claim test above; the older claim tests live in
// tests-integration/oneoff-adopt-owner-claims.test.js (not owned by this change).

test('a FOREIGN machine\'s membership row never claims a LOCAL session id', () => {
  const core = dbModule.getDomainDb('core');
  ensureSessionGroups(core);
  const LOCAL_ID = 'inst-claim-local-box';
  const FOREIGN_ID = 'inst-claim-other-box';
  const SHARED = 'sess-claim-shared-id';
  const FOREIGN_ONLY = 'sess-claim-foreign-only';
  const LOCAL_ONLY = 'sess-claim-local-only';
  core.prepare('INSERT OR REPLACE INTO instance_identity (instance_id) VALUES (?)').run(LOCAL_ID);
  const member = (machine, sessionId, groupId) => core.prepare(`INSERT OR REPLACE INTO session_group_members
    (machine, ctm_session_id, group_id, position, hlc) VALUES (?, ?, ?, 0, ?)`)
    .run(machine, sessionId, groupId, `hlc-${machine}-${sessionId}`);
  // A row another machine wrote under a session id that the LOCAL box also names — the replicated case:
  // this box's store holds the peer's membership rows verbatim, so the ids can collide.
  member(FOREIGN_ID, SHARED, 'grp_foreign');
  // …and a row only the PEER has, under an id the local box could otherwise be asked about.
  member(FOREIGN_ID, FOREIGN_ONLY, 'grp_foreign_only');
  // This box's OWN memberships: the shared id, and one of its own.
  member(LOCAL_ID, SHARED, 'grp_local');
  member(LOCAL_ID, LOCAL_ONLY, 'grp_local_only');

  const claims = readOwnerClaims([SHARED, FOREIGN_ONLY, LOCAL_ONLY]);
  assert.equal(claims.get(SHARED), 'group_member',
    'the shared id is claimed by THIS box\'s own row, not by the peer\'s');
  assert.equal(claims.has(FOREIGN_ONLY), false,
    'a FOREIGN machine\'s row is not this box\'s membership — its session id is never claimed here');
  assert.equal(claims.get(LOCAL_ONLY), 'group_member', 'this box\'s own row still claims its session');
});

test('an unresolvable local machine id keeps the pre-change claim (SAFETY rule)', () => {
  const core = dbModule.getDomainDb('core');
  ensureSessionGroups(core);
  const saved = core.prepare('SELECT instance_id FROM instance_identity LIMIT 1').get();
  core.prepare('DELETE FROM instance_identity').run();
  try {
    const CLAIMED = 'sess-claim-nomachine';
    const TOMBSTONE = 'sess-claim-nomachine-gone';
    // With no local id the read cannot name THIS box, so it must fall back to the machine-less query:
    // a grouped session is still claimed — it never LOSES its claim because the box could not name itself.
    core.prepare(`INSERT OR REPLACE INTO session_group_members (machine, ctm_session_id, group_id, position, hlc)
      VALUES (?, ?, 'grp_any', 0, 'hlc-any')`).run('inst-somewhere', CLAIMED);
    // …while a tombstone (group_id NULL) still is not a membership.
    core.prepare(`INSERT OR REPLACE INTO session_group_members (machine, ctm_session_id, group_id, position, hlc)
      VALUES (?, ?, NULL, 0, 'hlc-gone')`).run('inst-somewhere', TOMBSTONE);

    const claims = readOwnerClaims([CLAIMED, TOMBSTONE]);
    assert.equal(claims.get(CLAIMED), 'group_member',
      'no local id -> the machine predicate is dropped, the claim stands');
    assert.equal(claims.has(TOMBSTONE), false, 'a NULL group_id is never a membership');
  } finally {
    core.prepare('DELETE FROM instance_identity').run();
    if (saved && saved.instance_id) {
      core.prepare('INSERT OR REPLACE INTO instance_identity (instance_id) VALUES (?)').run(saved.instance_id);
    }
  }
});
