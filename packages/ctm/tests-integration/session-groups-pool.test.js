'use strict';

// @test-inputs: ../lib/api/session-groups.js ../lib/session-group-sync.js ../lib/session-group-peer.js ../lib/session-group-stamp.js ../lib/storage/session-group-store.js ../lib/session-group-merge.js ../lib/migrations/v74-session-groups.js ../lib/oneoff/ledger-instance.js

// The session-group POOL, end to end over the REAL HTTP handlers — lib/api/session-groups.js's own
// `_handlers` on machine A, whose replicator (lib/session-group-sync.js) dials machine B through
// lib/session-group-peer.js's own handlers.
//
// TWO MACHINES, ONE PROCESS, NO NETWORK. A is the machine the owner clicked on: its store is the
// process singleton (lib/session-group-stamp.js#groupStore), which is the store lib/api/session-groups.js
// #_storeFor() resolves, so every write below travels the real write path — validate, store, broadcast,
// push. B is only ever reached through A's `sendToMachine`, i.e. exactly the frames a real peer lane
// would carry, over an in-memory handle. No port is bound, no child is spawned, no real pool member is
// contacted, and no in-tree file is written.
//
// What is pinned here:
//   The write on A reaches B on the push that follows it, and — with that push dropped because B
//          was unreachable — on ONE digest tick, while the local write itself never fails.
//   POST /api/session-groups/:id/close closes A's own member locally and asks B for B's member
//          through `group.close_members`, which closes it with the very same `{type:'kill'}` frame; a
//          machine that cannot be reached keeps its members in `leftMembers`, nothing is queued, and an
//          unwired replicator claims nothing either.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const sessionGroupsApi = require('../lib/api/session-groups');
const { groupStore, resetGroupStore } = require('../lib/session-group-stamp');
const { createSessionGroupStore } = require('../lib/storage/session-group-store');
const { createSessionGroupPeerHandlers } = require('../lib/session-group-peer');
const { createSessionGroupSync } = require('../lib/session-group-sync');
const { digestOf } = require('../lib/session-group-merge');

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

// A strictly increasing millisecond clock shared by every store in this file: each HLC stamp is unique,
// so no two writes can collide on a stamp even though several store objects read the same handle.
let nextMs = Date.UTC(2026, 10, 17, 12, 0, 0);
function clk() {
  nextMs += 1000;
  return nextMs;
}

/** The fixture handle: the three tables the session-group route reads besides its own. */
function openDb(instanceId) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS instance_identity (instance_id TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS program_lanes (id TEXT PRIMARY KEY, program_id TEXT, ctm_session_id TEXT, slug TEXT);
    CREATE TABLE IF NOT EXISTS agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, agent_role TEXT, parent_agent_session_id TEXT);
  `);
  db.prepare('INSERT INTO instance_identity (instance_id, created_at) VALUES (?, ?)')
    .run(instanceId, '2026-11-17T00:00:00.000Z');
  return db;
}

/**
 * One CTM: its handle, its replica, its live sessions, its close recorder and its three group ops.
 * `makeStore` names where the replica comes from — machine A uses the process singleton (the API's own
 * resolver), the peer is built directly, because nothing else in this process resolves it.
 */
function openMachine(instanceId, makeStore) {
  const db = openDb(instanceId);
  const dbModule = { getDomainDb: () => db, flushWal: () => {} };
  const sessions = new Map();
  const closed = [];
  const machine = { instanceId, db, dbModule, sessions, closed, sent: [] };
  machine.store = makeStore({ db, dbModule });
  machine.closeSession = async (ws, msg) => {
    machine.closed.push(msg);
    machine.sessions.delete(String(msg.id));
  };
  machine.handlers = createSessionGroupPeerHandlers({
    store: machine.store,
    selfInstanceId: instanceId,
    getSession: (id) => machine.sessions.get(String(id)) || null,
    closeSession: machine.closeSession,
  });
  return machine;
}

/**
 * A two-machine pool. Machine A is the one the session-group API is configured for; `log` is the frame
 * log and `offline` is the set of machines the transport refuses to deliver to (a slept laptop).
 */
function pool() {
  resetGroupStore();
  sessionGroupsApi._reset();
  const log = [];
  const offline = new Set();
  const machines = new Map();
  const a = openMachine('inst-a', ({ dbModule }) => groupStore({
    dbModule,
    instanceId: 'inst-a',
    nowMs: clk,
  }));
  const b = openMachine('inst-b', ({ db }) => createSessionGroupStore({
    getCoreDb: () => db,
    instanceId: 'inst-b',
    nowMs: clk,
  }));
  machines.set('inst-a', a);
  machines.set('inst-b', b);

  // The transport A dials: the peer's handler runs in-process with the hub-attested origin, an accepted
  // op answers `{ok:true, result}`, and a REFUSAL arrives the way the relay lane types it.
  a.transport = async (req) => {
    log.push({ from: 'inst-a', to: req.machineInstanceId, op: req.op, args: req.args });
    const peer = machines.get(req.machineInstanceId);
    if (!peer || offline.has(req.machineInstanceId)) return { ok: false, code: 'machine_unreachable', retryable: true };
    const handler = peer.handlers[req.op];
    if (typeof handler !== 'function') return { ok: false, code: 'op_unknown' };
    const verdict = await handler(req.args, { machineInstanceId: 'inst-a', callerSessionId: String(req.callerSessionId || '') });
    if (!verdict || typeof verdict !== 'object' || verdict.ok !== true) {
      return { ok: false, code: String((verdict && verdict.code) || 'op_failed') };
    }
    return { ok: true, result: verdict };
  };

  // A's replicator: the SAME store the API writes through (a reader, so the store object the API
  // resolves is the one used), the peer list is the pool, and nothing is dialled for a machine that is
  // not a member.
  a.sync = createSessionGroupSync({
    store: () => a.store,
    sendToMachine: a.transport,
    listMembers: () => ['inst-a', 'inst-b'],
    localInstanceId: 'inst-a',
    now: clk,
    log: { warn: () => {} },
  });

  sessionGroupsApi.configure({
    dbModule: a.dbModule,
    instanceId: 'inst-a',
    readJsonRequestBody: async (req) => (req && req.__body) || {},
    sendJsonResponse: (res, status, payload) => { a.sent.push({ status, payload }); return undefined; },
    getSession: (id) => a.sessions.get(String(id)) || null,
    oneOffAttemptOf: () => null,
    broadcastSessionList: () => {},
    broadcastDataChanged: () => {},
    closeSession: a.closeSession,
    sessionGroupSync: a.sync,
  });

  return {
    log,
    offline,
    a,
    b,
    ops: (op) => log.filter((entry) => entry.op === op),
    /** Drive one route handler on A with a body and hand back its response. */
    async call(name, body, params = {}) {
      a.sent = [];
      await sessionGroupsApi._handlers[name]({ __body: body }, {}, null, params);
      return a.sent[a.sent.length - 1];
    },
  };
}

function wire(instanceId, sessionId) {
  return { machine: instanceId, ctmSessionId: sessionId };
}

function digestOfMachine(machine) {
  const rows = machine.store.rows();
  return digestOf(rows.groups, rows.members);
}

// --- The push ---------------------------------------------------------------------------

test('a group created on A appears on B through the write\'s own push, and A\'s answer is unchanged by it', async () => {
  const p = pool();
  const created = await p.call('handleCreate', {
    name: 'Pool',
    members: [wire('inst-a', 's-a'), wire('inst-b', 's-b')],
  });
  assert.equal(created.status, 201, JSON.stringify(created));
  const group = created.payload.group;

  await sessionGroupsApi._settlePushes(); // the push is FIRED, not awaited — a write never waits on a peer
  const pushed = p.ops('group.push');
  assert.equal(pushed.length, 1, 'exactly one op, one hop, never a digest on a write');
  assert.equal(pushed[0].to, 'inst-b');
  assert.deepEqual(Object.keys(pushed[0].args), ['rows']);
  assert.deepEqual(pushed[0].args.rows.groups.map((row) => row.id), [group.id], 'the group row');
  assert.deepEqual(pushed[0].args.rows.members.map((row) => [row.machine, row.ctm_session_id]), [['inst-a', 's-a'], ['inst-b', 's-b']]);

  const onB = p.b.store.list();
  assert.equal(onB.length, 1, 'B holds the group');
  assert.equal(onB[0].id, group.id);
  assert.equal(onB[0].name, 'Pool');
  assert.deepEqual(onB[0].members.map((m) => [m.machine, m.ctmSessionId]), [['inst-a', 's-a'], ['inst-b', 's-b']]);
  assert.equal(digestOfMachine(p.a), digestOfMachine(p.b), 'one state on both replicas');
  assert.equal(p.b.closed.length, 0, 'a push closes nothing on the peer');
});

test('a push to a slept machine is dropped without failing the write, and ONE digest tick converges', async () => {
  const p = pool();
  p.offline.add('inst-b');
  const created = await p.call('handleCreate', { name: 'Slept', members: [wire('inst-a', 's-a')] });
  assert.equal(created.status, 201, 'the local write is committed whatever the peer does');
  await sessionGroupsApi._settlePushes();

  assert.equal(p.ops('group.push').length, 1, 'the push was attempted');
  assert.equal(p.b.store.list().length, 0, 'and lost: B was asleep');
  assert.equal(p.a.store.list().length, 1, 'A keeps its own replica (unreachable is unknown, not gone)');

  p.offline.delete('inst-b');
  const summary = await p.a.sync.tick();
  assert.equal(summary.members, 1);
  assert.equal(summary.same, 0, 'the digests differed');
  assert.equal(summary.pulled, 0, 'B held nothing A was missing');
  assert.equal(summary.pushed, 1, 'A pushed its own rows back on the same tick');
  assert.deepEqual(summary.failures, []);
  assert.deepEqual(p.b.store.list().map((g) => g.id), [created.payload.group.id]);
  assert.equal(digestOfMachine(p.a), digestOfMachine(p.b), 'one exchange converged both sides');

  const settled = await p.a.sync.tick();
  assert.equal(settled.same, 1, 'the next tick finds one state');
  assert.equal(settled.pulled, 0);
  assert.equal(settled.pushed, 0);
});

// --- The cross-machine close ------------------------------------------------------------

test("close on A closes A's member locally and B's member through group.close_members, with the same frame", async () => {
  const p = pool();
  const created = await p.call('handleCreate', {
    name: 'Both machines',
    members: [wire('inst-a', 's-a'), wire('inst-b', 's-b')],
  });
  assert.equal(created.status, 201, JSON.stringify(created));
  await sessionGroupsApi._settlePushes();
  p.a.sessions.set('s-a', { id: 's-a' });
  p.b.sessions.set('s-b', { id: 's-b' });

  const closed = await p.call('handleClose', { closeRunning: true }, { 1: created.payload.group.id });
  assert.equal(closed.status, 200, JSON.stringify(closed));
  assert.deepEqual(closed.payload, { closed: ['s-a', 's-b'], leftMembers: [], leftLanes: [] });

  const frame = { type: 'kill', id: 's-a', reason: 'session-group-close', closeRunningLanes: true };
  assert.deepEqual(p.a.closed, [frame], "A closed its own member through the route's own close path");
  assert.deepEqual(p.b.closed, [{ ...frame, id: 's-b' }], 'B closed ITS member through the very same frame');
  assert.equal(p.a.sessions.size, 0);
  assert.equal(p.b.sessions.size, 0);
  // ONE op for the whole remote machine, never one per member and never a queued retry.
  assert.equal(p.ops('group.close_members').length, 1);
  // The frame names the GROUP — the peer may only close sessions its own replica holds as live
  // members of that group.
  assert.deepEqual(p.ops('group.close_members')[0].args, {
    groupId: created.payload.group.id,
    members: [{ ctmSessionId: 's-b' }],
    closeRunning: true,
  });
});

test("an unreachable machine's members stay in leftMembers and nothing is queued for later", async () => {
  const p = pool();
  const created = await p.call('handleCreate', {
    name: 'Half reachable',
    members: [wire('inst-a', 's-a'), wire('inst-b', 's-b')],
  });
  await sessionGroupsApi._settlePushes();
  p.a.sessions.set('s-a', { id: 's-a' });
  p.b.sessions.set('s-b', { id: 's-b' });
  p.offline.add('inst-b');

  const closed = await p.call('handleClose', { closeRunning: true }, { 1: created.payload.group.id });
  assert.equal(closed.status, 200, JSON.stringify(closed));
  assert.deepEqual(closed.payload, {
    closed: ['s-a'],
    leftMembers: [{ machine: 'inst-b', ctmSessionId: 's-b' }],
    leftLanes: [],
  });
  assert.equal(p.a.sessions.size, 0, "the unreachable leg did not stop A's own close");
  assert.equal(p.b.sessions.has('s-b'), true, 'B still holds its session — nothing was killed behind its back');

  // Nothing is queued: the attempt happened once, and the 60 s tick only moves ROWS, it never closes.
  assert.equal(p.ops('group.close_members').length, 1);
  await p.a.sync.tick();
  assert.equal(p.ops('group.close_members').length, 1, 'no retry was queued');
  assert.equal(p.b.sessions.has('s-b'), true, 'a tick never closes anything');
});

test('a running member without closeRunning is refused before any machine is dialled', async () => {
  const p = pool();
  const created = await p.call('handleCreate', {
    name: 'Refused',
    members: [wire('inst-a', 's-a'), wire('inst-b', 's-b')],
  });
  p.a.sessions.set('s-a', { id: 's-a' });
  p.b.sessions.set('s-b', { id: 's-b' });

  const refused = await p.call('handleClose', {}, { 1: created.payload.group.id });
  assert.equal(refused.status, 409, JSON.stringify(refused));
  assert.deepEqual(refused.payload, { error: 'group_members_running', running: ['s-a'] });
  assert.equal(p.ops('group.close_members').length, 0, 'a refused close asks no other machine');
  assert.equal(p.a.closed.length, 0);
  assert.equal(p.b.sessions.has('s-b'), true);
});

test('an unwired replicator claims nothing — remote members stay left instead of reported closed', async () => {
  const p = pool();
  const created = await p.call('handleCreate', {
    name: 'No pool',
    members: [wire('inst-a', 's-a'), wire('inst-b', 's-b')],
  });
  await sessionGroupsApi._settlePushes();
  const withPool = p.ops('group.push').length;
  assert.equal(withPool, 1);

  // Re-configure the SAME machine with no replicator at all: this CTM is in no pool.
  sessionGroupsApi.configure({ sessionGroupSync: null });
  p.a.sessions.set('s-a', { id: 's-a' });
  p.b.sessions.set('s-b', { id: 's-b' });
  const closed = await p.call('handleClose', { closeRunning: true }, { 1: created.payload.group.id });
  assert.equal(closed.status, 200, JSON.stringify(closed));
  assert.deepEqual(closed.payload, {
    closed: ['s-a'],
    leftMembers: [{ machine: 'inst-b', ctmSessionId: 's-b' }],
    leftLanes: [],
  });
  assert.equal(p.ops('group.close_members').length, 0, 'an unwired pipeline dials nobody');
  assert.equal(p.b.sessions.has('s-b'), true);
});
