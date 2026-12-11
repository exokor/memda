'use strict';

// @test-inputs: ../lib/session-group-sync.js ../lib/session-group-peer.js ../lib/session-group-merge.js ../lib/session-group-stamp.js ../lib/storage/session-group-store.js ../lib/migrations/v74-session-groups.js ../lib/program/program-op-names.js

// The session-group REPLICATOR, at the unit tier.
//
// The world is two (sometimes three) in-memory replicas — `new Database(':memory:')` behind
// lib/storage/session-group-store.js, exactly tests/session-group-store.test.js's shape — wired to each
// other through lib/session-group-peer.js's real handlers. No port, no child process, no process.env
// write, no in-tree file, and NO real pool member is ever contacted: the "transport" is a function that
// calls the peer's handler in-process with the hub-attested identity a real frame would carry.
//
// What is pinned here:
//   A write on A reaches B on the push, and — with the push dropped — on ONE digest tick.
//   A concurrent rename on A and pin on B converge onto BOTH replicas, and a dissolve on A
//          crossing an add on B converges to a LIVE group holding B's member.
//   B's own replica is what answers park protection for B's member of a group pinned on A —
//          no call to A at park time, because the pin arrived as a replicated ROW.
//   An inbound push causes ZERO outbound ops ("one hop" is structural: the receiver's
//          handler module cannot reach a transport at all).
//   The tombstone purge removes >30-day tombstones and keeps younger ones.
//   A cross-machine close asks the machine that owns the members, and a machine outside the pool
//          is never dialled (its members stay left).
//   plus the shape of the ops themselves (refusal vocabulary, the digest answer, the caller check).

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createSessionGroupStore } = require('../lib/storage/session-group-store');
const { createSessionGroupPeerHandlers } = require('../lib/session-group-peer');
const { createSessionGroupSync, TOMBSTONE_TTL_MS } = require('../lib/session-group-sync');
const { digestOf } = require('../lib/session-group-merge');
const { groupPinnedFor, groupMembershipOf } = require('../lib/session-group-stamp');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// ONE fake clock for the whole file, advanced by the test: the stores' HLCs and the replicator's purge
// cutoff read the same number, so "30 days old" is a fact this file controls rather than wall-clock luck.
// The HLC only ever moves FORWARD (`createHlc` clamps to `lastMs`), so an old stamp is made by starting
// the world in the past, never by winding the clock back.
const T0 = Date.UTC(2026, 10, 17, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
let clockMs = T0;
function advance(ms) {
  clockMs += ms;
  return clockMs;
}
function setClock(ms) {
  clockMs = ms;
  return clockMs;
}

/** One CTM: its replica, its session map, its close recorder and its op handlers. */
function machine(instanceId) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const sessions = new Map();
  const closed = [];
  const store = createSessionGroupStore({
    getCoreDb: () => db,
    flushWal: () => {},
    instanceId,
    now: () => new Date(clockMs).toISOString(),
    nowMs: () => clockMs,
  });
  const record = { instanceId, db, store, sessions, closed };
  record.handlers = createSessionGroupPeerHandlers({
    store,
    selfInstanceId: instanceId,
    getSession: (id) => sessions.get(String(id)) || null,
    // The sync peer's own close path passes its STATIC source label as the third
    // argument, so the accepted-close record names this route (the frame itself is unchanged).
    closeSession: async (ws, msg, opts) => {
      record.closed.push({ ws, msg, opts });
      sessions.delete(String(msg.id));
    },
  });
  return record;
}

/**
 * The pool: several machines plus the frame log. `transportFor(self)` is what a real box lane provides —
 * the peer's own handler runs in-process with a hub-attested `{machineInstanceId}`, a REFUSAL comes back
 * the way the relay lane types it (a transport-level `{ok:false, code}`), and an accepted op comes back
 * as `{ok:true, result}`.
 */
function pool(...ids) {
  const machines = new Map(ids.map((id) => [id, machine(id)]));
  const log = [];
  const transportFor = (selfId, { offline = [] } = {}) => async (req) => {
    log.push({ from: selfId, to: req.machineInstanceId, op: req.op, args: req.args });
    const peer = machines.get(req.machineInstanceId);
    if (!peer || offline.includes(req.machineInstanceId)) return { ok: false, code: 'machine_unreachable', retryable: true };
    const handler = peer.handlers[req.op];
    if (typeof handler !== 'function') return { ok: false, code: 'op_unknown' };
    const verdict = await handler(req.args, {
      machineInstanceId: selfId,
      callerSessionId: String(req.callerSessionId || ''),
    });
    if (!verdict || typeof verdict !== 'object' || verdict.ok !== true) {
      return { ok: false, code: String((verdict && verdict.code) || 'op_failed') };
    }
    return { ok: true, result: verdict };
  };
  const syncFor = (selfId, opts = {}) => createSessionGroupSync({
    store: machines.get(selfId).store,
    sendToMachine: transportFor(selfId, opts),
    listMembers: () => [...machines.keys()],
    localInstanceId: selfId,
    now: () => clockMs,
    log: { warn: () => {} },
  });
  const sent = (from, op) => log.filter((entry) => entry.from === from && (!op || entry.op === op));
  return { machines, log, transportFor, syncFor, sent };
}

function member(sessionId, machineId) {
  return { machine: machineId, ctmSessionId: sessionId };
}

/** The convergence unit the tick compares: one digest per replica. */
function digestOfStore(store) {
  const rows = store.rows();
  return digestOf(rows.groups, rows.members);
}

// --- the op set and the caller check ----------------------------------------------------------

test('the three group ops are on the closed program op set', () => {
  const { PROGRAM_OPS } = require('../lib/program/program-op-names');
  // The home fetch appends `object.attest` to this same closed set, so
  // the trio is no longer the TAIL of the list. Filter by prefix rather than by position: the claim
  // under test is "these three, and only these three, group ops ride the program transport".
  assert.deepEqual(
    [...PROGRAM_OPS].filter((op) => op.startsWith('group.')),
    ['group.push', 'group.digest', 'group.close_members'],
  );
  assert.equal(Object.isFrozen(PROGRAM_OPS), true, 'the set stays closed');
});

test('identity: an unattested frame is refused by every group op, and nothing is merged', async () => {
  const a = machine('inst-a');
  const group = a.store.create({ name: 'G', members: [member('s-1', 'inst-a')] }).group;
  const rows = a.store.rowsFor({ groupIds: [group.id] });
  assert.deepEqual(await a.handlers['group.push']({ rows }, {}), { ok: false, code: 'caller_not_verified' });
  assert.deepEqual(await a.handlers['group.push']({ rows }, { machineInstanceId: '' }), { ok: false, code: 'caller_not_verified' });
  assert.deepEqual(await a.handlers['group.digest']({ digest: 'x' }, {}), { ok: false, code: 'caller_not_verified' });
  assert.deepEqual(await a.handlers['group.close_members']({ members: [member('s-1', 'inst-a')] }, {}), { ok: false, code: 'caller_not_verified' });
  assert.deepEqual(await a.handlers['group.push']({ notRows: true }, { machineInstanceId: 'inst-b' }), { ok: false, code: 'invalid_request' });
});

test('group.digest answers {same:true} only for the digest it holds, else its own rows', async () => {
  const a = machine('inst-a');
  const b = machine('inst-b');
  const group = a.store.create({ name: 'G', members: [member('s-1', 'inst-a')] }).group;
  const rows = a.store.rowsFor({ groupIds: [group.id] });

  // B holds nothing and an EMPTY digest names no state, so B answers its (empty) rows, unchanged.
  assert.deepEqual(
    await b.handlers['group.digest']({ digest: '' }, { machineInstanceId: 'inst-a' }),
    { ok: true, rows: { groups: [], members: [] } },
  );
  await b.handlers['group.push']({ rows }, { machineInstanceId: 'inst-a' });
  const answered = await b.handlers['group.digest']({ digest: 'not-the-digest' }, { machineInstanceId: 'inst-a' });
  assert.equal(answered.ok, true);
  assert.equal(answered.rows.groups.length, 1);
  assert.deepEqual(
    await b.handlers['group.digest']({ digest: digestOf(answered.rows.groups, answered.rows.members) }, { machineInstanceId: 'inst-a' }),
    { ok: true, same: true },
  );
});

// --- push (one hop)

test('push: one local write pushes its changed rows to every OTHER pool member', async () => {
  const p = pool('inst-a', 'inst-b', 'inst-c');
  const a = p.syncFor('inst-a');
  const storeA = p.machines.get('inst-a').store;
  const group = storeA.create({ name: 'Groceries', members: [member('s-1', 'inst-a')] }).group;

  const summary = await a.pushRows(storeA.rowsFor({ groupIds: [group.id] }));
  assert.deepEqual(summary, { members: 2, sent: 2, failed: 0, failures: [] }, 'B and C, never A itself');
  assert.deepEqual(p.sent('inst-a').map((entry) => entry.to), ['inst-b', 'inst-c']);
  for (const id of ['inst-b', 'inst-c']) {
    const listed = p.machines.get(id).store.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, group.id);
    assert.equal(listed[0].name, 'Groceries');
    assert.deepEqual(listed[0].members, [{ machine: 'inst-a', ctmSessionId: 's-1', position: 0 }]);
  }
});

test('a CTM with no pool does nothing: no member, no send, no digest, no error', async () => {
  const p = pool('inst-a');
  const a = p.syncFor('inst-a');
  const storeA = p.machines.get('inst-a').store;
  const group = storeA.create({ name: 'Solo', members: [member('s-1', 'inst-a')] }).group;
  assert.deepEqual(await a.pushRows(storeA.rowsFor({ groupIds: [group.id] })), { members: 0, sent: 0, failed: 0, failures: [] });
  const summary = await a.tick();
  assert.equal(summary.enabled, false);
  assert.equal(summary.members, 0);
  assert.equal(p.log.length, 0, 'nothing was even addressed');
});

test('one hop: an inbound push causes ZERO outbound ops — the receiving handler has no transport', async () => {
  const p = pool('inst-a', 'inst-b');
  const b = p.machines.get('inst-b');
  const group = p.machines.get('inst-a').store
    .create({ name: 'G', members: [member('s-1', 'inst-a'), member('s-2', 'inst-b')] }).group;
  const rows = p.machines.get('inst-a').store.rowsFor({ groupIds: [group.id] });

  // Drive B's HANDLER directly: this is exactly what an inbound frame reaches.
  const verdict = await b.handlers['group.push']({ rows }, { machineInstanceId: 'inst-a' });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.applied, 3, 'the group row and its two member rows');
  assert.equal(p.log.filter((entry) => entry.from === 'inst-b').length, 0, 'B sent nothing back');

  const beforeA = p.sent('inst-a').length;
  await b.handlers['group.push']({ rows }, { machineInstanceId: 'inst-a' });
  assert.equal(p.sent('inst-b').length, 0);
  assert.equal(p.sent('inst-a').length, beforeA, 'A did not resend either');
  // …and the module cannot re-send even by accident: it never requires the transport.
  const source = require('node:fs').readFileSync(require.resolve('../lib/session-group-peer'), 'utf8');
  assert.equal(/require\((['"])[^'"]*peer-transport/.test(source), false, 'no transport in the receiver module');
});

test('digest tick: with the push dropped, ONE tick carries the group to the other replica', async () => {
  const p = pool('inst-a', 'inst-b');
  const a = p.syncFor('inst-a');
  const storeA = p.machines.get('inst-a').store;
  const group = storeA.create({ name: 'Dropped', members: [member('s-1', 'inst-a')] }).group;
  assert.equal(p.machines.get('inst-b').store.list().length, 0, 'the push never happened');

  const summary = await a.tick();
  assert.equal(summary.enabled, true);
  assert.equal(summary.members, 1);
  assert.equal(summary.same, 0);
  assert.equal(summary.pulled, 0, 'B held nothing to merge in');
  assert.equal(summary.pushed, 1, 'A pushed its own rows back on the same tick');
  assert.deepEqual(summary.failures, []);
  assert.deepEqual(p.machines.get('inst-b').store.list().map((g) => g.id), [group.id]);

  // Converged: the NEXT tick finds one digest on both sides and moves nothing.
  const settled = await a.tick();
  assert.equal(settled.same, 1);
  assert.equal(settled.pulled, 0);
  assert.equal(settled.pushed, 0);
  assert.equal(settled.unreachable, 0);
});

test('the tick never throws on an unreachable member: the leg is counted, nothing is dropped locally', async () => {
  const p = pool('inst-a', 'inst-b');
  const storeA = p.machines.get('inst-a').store;
  const group = storeA.create({ name: 'Kept', members: [member('s-1', 'inst-a')] }).group;
  const summary = await p.syncFor('inst-a', { offline: ['inst-b'] }).tick();
  assert.equal(summary.unreachable, 1);
  assert.deepEqual(summary.failures, [{ machine: 'inst-b', code: 'machine_unreachable' }]);
  assert.equal(storeA.list().length, 1, 'A keeps its own replica');
  assert.equal(storeA.list()[0].id, group.id);
});

// --- Convergence ------------------------------------------------------------------------

test('a rename on A and a pin on B both survive — one tick converges both replicas', async () => {
  const p = pool('inst-a', 'inst-b');
  const [a, b] = [p.syncFor('inst-a'), p.syncFor('inst-b')];
  const storeA = p.machines.get('inst-a').store;
  const storeB = p.machines.get('inst-b').store;
  const group = storeA.create({ name: 'First', members: [member('s-1', 'inst-a'), member('s-2', 'inst-b')] }).group;
  await a.pushRows(storeA.rowsFor({ groupIds: [group.id] }));
  assert.equal(storeB.list()[0].name, 'First');

  advance(1000);
  storeA.rename(group.id, 'Renamed on A');
  advance(1000);
  storeB.setPinned(group.id, true);

  await a.tick();
  assert.equal(storeA.list()[0].name, 'Renamed on A');
  assert.equal(storeB.list()[0].name, 'Renamed on A');
  assert.equal(storeA.list()[0].pinned, true, 'A learned the pin');
  assert.equal(storeB.list()[0].pinned, true, 'B kept its own pin');
  assert.equal(digestOfStore(storeA), digestOfStore(storeB), 'one state on both');

  // Both sides now answer `same` — the replicas are identical, not merely equivalent.
  assert.equal((await a.tick()).same, 1);
  assert.equal((await b.tick()).same, 1);
});

test("add wins: a dissolve on A crossing an add on B converges to a LIVE group holding B's member", async () => {
  const p = pool('inst-a', 'inst-b');
  const a = p.syncFor('inst-a');
  const storeA = p.machines.get('inst-a').store;
  const storeB = p.machines.get('inst-b').store;
  const group = storeA.create({ name: 'Race', members: [member('s-1', 'inst-a')] }).group;
  await a.pushRows(storeA.rowsFor({ groupIds: [group.id] }));
  assert.equal(storeB.list().length, 1);

  advance(1000);
  storeA.dissolve(group.id); // the owner ungroups on A
  advance(1000);
  storeB.addMember(group.id, member('s-2', 'inst-b')); // …while a session is added on B

  await a.tick(); // one exchange: A merges B's rows, then pushes its merged rows back
  const live = storeA.list();
  assert.equal(live.length, 1, 'the group is LIVE on A — the add beat the dissolve');
  assert.equal(live[0].id, group.id);
  assert.deepEqual(live[0].members, [{ machine: 'inst-b', ctmSessionId: 's-2', position: 1 }]);
  assert.equal(digestOfStore(storeA), digestOfStore(storeB), 'B converged to the same state');

  // Idempotent: replaying the same rows changes nothing.
  await a.pushRows(storeA.rows());
  assert.deepEqual(storeB.list(), storeA.list());
});

// --- Park protection stays local ----------------------------------------------------------

test("park protection for B's member of a group pinned on A comes from B's OWN replica, with no call to A", async () => {
  const p = pool('inst-a', 'inst-b');
  const a = p.syncFor('inst-a');
  const storeA = p.machines.get('inst-a').store;
  const storeB = p.machines.get('inst-b').store;
  const group = storeA.create({ name: 'Pinned', members: [member('s-1', 'inst-a'), member('s-b', 'inst-b')] }).group;
  advance(1000);
  storeA.setPinned(group.id, true);
  await a.pushRows(storeA.rowsFor({ groupIds: [group.id] }));

  const framesBefore = p.log.length;
  // B's member, read the way the lifecycle view reads it: B's own store, B's own instance id.
  const session = { ctmSessionId: 's-b' };
  const membership = groupMembershipOf(session, { store: storeB, localInstanceId: 'inst-b' });
  assert.equal(membership.pinned, true);
  assert.equal(groupPinnedFor(session, { store: storeB, localInstanceId: 'inst-b' }), true);
  assert.equal(p.log.length, framesBefore, 'the park decision dialled nobody');
  // The pin lives on the ROW, so a session that is not a member is still unpinned.
  assert.equal(groupPinnedFor({ ctmSessionId: 's-other' }, { store: storeB, localInstanceId: 'inst-b' }), false);
  // …and A's own replica answers for A's member.
  assert.equal(groupPinnedFor({ ctmSessionId: 's-1' }, { store: storeA, localInstanceId: 'inst-a' }), true);
});

// --- cross-machine close -------------------------------------------------------------------

test('group.close_members closes the members THIS machine owns, through its own close path', async () => {
  const p = pool('inst-a', 'inst-b');
  const b = p.machines.get('inst-b');
  b.sessions.set('s-b', { id: 's-b' });
  b.sessions.set('s-b2', { id: 's-b2' });
  // The group has to exist in B's OWN replica and hold these sessions as its live members: the op
  // closes a session only when it is a live member of the named group HERE.
  const group = b.store.create({ name: 'G', members: [member('s-b', 'inst-b'), member('s-b2', 'inst-b')] }).group;

  const verdict = await b.handlers['group.close_members'](
    { groupId: group.id, members: [{ ctmSessionId: 's-b' }, { ctmSessionId: 's-b2' }], closeRunning: true },
    { machineInstanceId: 'inst-a' },
  );
  assert.deepEqual(verdict, { ok: true, closed: ['s-b', 's-b2'], leftLanes: [] });
  assert.deepEqual(b.closed, [
    { ws: null, msg: { type: 'kill', id: 's-b', reason: 'session-group-close', closeRunningLanes: true }, opts: { source: 'peer-session-group-close' } },
    { ws: null, msg: { type: 'kill', id: 's-b2', reason: 'session-group-close', closeRunningLanes: true }, opts: { source: 'peer-session-group-close' } },
  ], 'the frame POST /api/session-groups/:id/close sends for a local member, with this route as the close source');
  assert.equal(b.sessions.size, 0, 'both are gone on B');
});

test('a frame with NO group id is refused, and a session that is not a live member of the group is left alone', async () => {
  const p = pool('inst-a', 'inst-b');
  const b = p.machines.get('inst-b');
  b.sessions.set('s-b', { id: 's-b' });
  b.sessions.set('s-other', { id: 's-other' });
  const group = b.store.create({ name: 'G', members: [member('s-b', 'inst-b')] }).group;
  const elsewhere = b.store.create({ name: 'Other', members: [member('s-other', 'inst-b')] }).group;

  // (a) no group id at all -> refused, nothing touched.
  assert.deepEqual(
    await b.handlers['group.close_members']({ members: [{ ctmSessionId: 's-b' }], closeRunning: true }, { machineInstanceId: 'inst-a' }),
    { ok: false, code: 'invalid_request' },
  );
  // (b) a local session that is in NO group, or in ANOTHER group, is never killed: it is named as left.
  const verdict = await b.handlers['group.close_members'](
    { groupId: group.id, members: [{ ctmSessionId: 's-other' }, { ctmSessionId: 'never-grouped' }], closeRunning: true },
    { machineInstanceId: 'inst-a' },
  );
  assert.deepEqual(verdict, {
    ok: true,
    closed: [],
    leftLanes: [
      { machine: 'inst-b', ctmSessionId: 's-other' },
      { machine: 'inst-b', ctmSessionId: 'never-grouped' },
    ],
  });
  assert.deepEqual(b.closed, [], 'nothing was killed');
  assert.equal(b.sessions.has('s-other'), true);
  assert.equal(elsewhere.id !== group.id, true, 'the second group is a real, different group');

  // (c) …and the group's OWN live member still closes under the same frame.
  const closed = await b.handlers['group.close_members'](
    { groupId: group.id, members: [{ ctmSessionId: 's-b' }], closeRunning: true },
    { machineInstanceId: 'inst-a' },
  );
  assert.deepEqual(closed, { ok: true, closed: ['s-b'], leftLanes: [] });
  assert.equal(b.sessions.has('s-b'), false);
});

test('a running member without closeRunning is refused, and nothing is killed', async () => {
  const p = pool('inst-a', 'inst-b');
  const b = p.machines.get('inst-b');
  b.sessions.set('s-b', { id: 's-b' });
  const group = b.store.create({ name: 'G', members: [member('s-b', 'inst-b')] }).group;
  const verdict = await b.handlers['group.close_members'](
    { groupId: group.id, members: [{ ctmSessionId: 's-b' }] },
    { machineInstanceId: 'inst-a' },
  );
  assert.deepEqual(verdict, { ok: false, code: 'group_members_running', running: ['s-b'] });
  assert.equal(b.closed.length, 0);
});

test('a member named for ANOTHER machine is reported in leftLanes, never claimed closed', async () => {
  const p = pool('inst-a', 'inst-b', 'inst-c');
  const b = p.machines.get('inst-b');
  b.sessions.set('s-b', { id: 's-b' });
  const group = b.store.create({ name: 'G', members: [member('s-b', 'inst-b')] }).group;
  const verdict = await b.handlers['group.close_members'](
    { groupId: group.id, members: [{ ctmSessionId: 's-b' }, { machine: 'inst-c', ctmSessionId: 's-c' }], closeRunning: true },
    { machineInstanceId: 'inst-a' },
  );
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.closed, ['s-b']);
  assert.deepEqual(verdict.leftLanes, [{ machine: 'inst-c', ctmSessionId: 's-c' }]);
});

test('a member with no close path is a named refusal, not a silent success', async () => {
  const b = machine('inst-b');
  b.sessions.set('s-b', { id: 's-b' });
  const group = b.store.create({ name: 'G', members: [member('s-b', 'inst-b')] }).group;
  const handlers = createSessionGroupPeerHandlers({
    store: b.store,
    selfInstanceId: 'inst-b',
    getSession: (id) => b.sessions.get(String(id)) || null,
  });
  assert.deepEqual(
    await handlers['group.close_members']({ groupId: group.id, members: [{ ctmSessionId: 's-b' }], closeRunning: true }, { machineInstanceId: 'inst-a' }),
    { ok: false, code: 'close_unavailable' },
  );
});

test('a machine OUTSIDE the pool is never dialled — its members stay left, nothing is queued', async () => {
  const p = pool('inst-a', 'inst-b');
  const a = p.syncFor('inst-a');
  assert.deepEqual(
    await a.closeMembers('inst-nowhere', [{ ctmSessionId: 's-x' }], { closeRunning: true, groupId: 'grp_0000000000000001' }),
    { ok: false, code: 'machine_unreachable' },
  );
  assert.equal(p.log.length, 0, 'no frame was created for a machine that is not a pool member');
  assert.deepEqual(await a.closeMembers('', [{ ctmSessionId: 's-x' }], { groupId: 'grp_0000000000000001' }), { ok: false, code: 'machine_required' });
  // A caller that names no group is refused before anything is dialled.
  assert.deepEqual(await a.closeMembers('inst-b', [{ ctmSessionId: 's-x' }], {}), { ok: false, code: 'group_required' });
  assert.deepEqual(await a.closeMembers('inst-b', [], { groupId: 'grp_0000000000000001' }), { ok: true, closed: [], leftLanes: [] });

  // In the pool, the close travels as ONE op carrying the GROUP ID and every member of that machine.
  const b = p.machines.get('inst-b');
  b.sessions.set('s-b', { id: 's-b' });
  const rows = p.machines.get('inst-b').store.create({ name: 'G', members: [member('s-b', 'inst-b')] }).group;
  const inside = await a.closeMembers('inst-b', [{ ctmSessionId: 's-b' }], { closeRunning: true, groupId: rows.id });
  assert.deepEqual(inside, { ok: true, closed: ['s-b'], leftLanes: [] });
  assert.deepEqual(p.sent('inst-a').map((entry) => entry.op), ['group.close_members']);
  assert.deepEqual(p.log[0].args, { groupId: rows.id, members: [{ ctmSessionId: 's-b' }], closeRunning: true });
  assert.equal(b.sessions.size, 0, 'B closed it through its own close path');

  // An UNREACHABLE member is a named failure, and the caller still holds the member to report as left.
  const offline = p.syncFor('inst-a', { offline: ['inst-b'] });
  assert.deepEqual(
    await offline.closeMembers('inst-b', [{ ctmSessionId: 's-b' }], { closeRunning: true, groupId: rows.id }),
    { ok: false, code: 'machine_unreachable' },
  );
});

test('a refused close (the wrapped verdict shape the local-origin lane uses) is read as a refusal', async () => {
  const store = machine('inst-a').store;
  const sync = createSessionGroupSync({
    store,
    sendToMachine: async () => ({ ok: true, result: { ok: false, code: 'close_unavailable' } }),
    listMembers: () => ['inst-b'],
    localInstanceId: 'inst-a',
    log: { warn: () => {} },
  });
  assert.deepEqual(
    await sync.closeMembers('inst-b', [{ ctmSessionId: 's-b' }], { groupId: 'grp_0000000000000002' }),
    { ok: false, code: 'close_unavailable' },
  );
});

// --- one malformed row never takes the frame down -------------------------------------------

test('a push frame with one malformed row and one good row applies the good row', async () => {
  const p = pool('inst-a', 'inst-b');
  const b = p.machines.get('inst-b');
  const source = p.machines.get('inst-a').store;
  const good = source.create({ name: 'Good', members: [member('s-1', 'inst-a')] }).group;
  const goodRows = source.rowsFor({ groupIds: [good.id] });
  // A row missing a NOT NULL column (`name`) — the shape a version-skewed peer can send. Before the fix
  // this bound badly and rolled back EVERY row in the frame, the good one included.
  const badRow = { id: 'grp_00000000000000ff', name_hlc: '0000000000001.0000.inst-z', pinned: 0, pinned_hlc: '0000000000001.0000.inst-z', deleted: 0, deleted_hlc: '0000000000001.0000.inst-z', created_at: '', created_by: 'inst-z' };
  delete badRow.name;

  const verdict = await b.handlers['group.push']({ rows: { groups: [badRow, ...goodRows.groups], members: goodRows.members } }, { machineInstanceId: 'inst-a' });
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.applied, 2, 'the good group row and its member row landed; the bad row was skipped');
  assert.deepEqual(b.store.list().map((group) => group.id), [good.id]);
  assert.equal(b.store.rows().groups.some((row) => row.id === badRow.id), false, 'the malformed row was not stored');
});

test('the digest leg has the same disposition — a bad row in the answer is skipped, the good one merges', async () => {
  const p = pool('inst-a', 'inst-b');
  const source = p.machines.get('inst-a').store;
  const local = p.machines.get('inst-b').store;
  const good = source.create({ name: 'Good', members: [member('s-1', 'inst-a')] }).group;
  const goodRows = source.rowsFor({ groupIds: [good.id] });
  const bad = { id: 'grp_00000000000000fe', pinned: 0, deleted: 0 };
  // The peer answers this machine's digest with its rows (no `same:true`), one of them malformed.
  const sync = createSessionGroupSync({
    store: local,
    sendToMachine: async () => ({ ok: true, result: { rows: { groups: [bad, ...goodRows.groups], members: goodRows.members } } }),
    listMembers: () => ['inst-b'],
    localInstanceId: 'inst-a',
    log: { warn: () => {} },
  });
  const summary = await sync.tick();
  assert.equal(summary.pulled, 2, 'the good group row and its member row merged on the digest leg');
  assert.deepEqual(local.list().map((group) => group.id), [good.id]);
  assert.equal(local.rows().groups.some((row) => row.id === bad.id), false, 'the malformed row was skipped here too');
});

// --- Tombstones ---------------------------------------------------------------------------

test('the tick purges tombstones older than 30 days and keeps younger ones', async () => {
  assert.equal(TOMBSTONE_TTL_MS, 30 * DAY_MS);
  const p = pool('inst-a', 'inst-b');
  const a = p.syncFor('inst-a');
  const storeA = p.machines.get('inst-a').store;
  const storeB = p.machines.get('inst-b').store;

  // An OLD tombstone: a group created and dissolved 31 days ago, its member row left behind as NULL.
  setClock(T0 - 31 * DAY_MS);
  const old = storeA.create({ name: 'Old', members: [member('s-old', 'inst-a')] }).group;
  advance(1000);
  storeA.dissolve(old.id);
  const oldRows = storeA.rows();
  assert.equal(oldRows.groups.find((row) => row.id === old.id).deleted, 1);
  assert.equal(oldRows.members.find((row) => row.ctm_session_id === 's-old').group_id, null);

  // A YOUNG tombstone: the same thing, a moment ago.
  setClock(T0);
  const young = storeA.create({ name: 'Young', members: [member('s-young', 'inst-a')] }).group;
  advance(1000);
  storeA.dissolve(young.id);

  const summary = await a.tick();
  assert.equal(summary.purged.groups, 1, 'the >30-day group tombstone went');
  assert.equal(summary.purged.members, 1, 'its orphaned member tombstone went too');
  const rows = storeA.rows();
  assert.equal(rows.groups.some((row) => row.id === old.id), false, 'the old group row is gone');
  assert.equal(rows.members.some((row) => row.ctm_session_id === 's-old'), false, 'the old member tombstone is gone');
  assert.equal(rows.groups.some((row) => row.id === young.id), true, 'the young group tombstone is kept');
  assert.equal(rows.members.some((row) => row.ctm_session_id === 's-young'), true, 'so is the young member tombstone');
  // A purge is a LOCAL storage sweep, not a broadcast: it reached no peer's replica.
  assert.equal(storeB.rows().groups.length, 2, 'B still holds both group rows (it never purged)');

  // The exact boundary: a row a moment younger than the TTL is kept.
  const store = machine('inst-c').store;
  setClock(T0);
  const edge = store.create({ name: 'Edge', members: [member('s-edge', 'inst-c')] }).group;
  setClock(T0 + 1);
  store.dissolve(edge.id);
  const keeper = createSessionGroupSync({
    store,
    sendToMachine: async () => ({ ok: true, result: { ok: true, applied: 0 } }),
    listMembers: () => ['inst-d'],
    localInstanceId: 'inst-c',
    now: () => T0 + 1 + 30 * DAY_MS,
    log: { warn: () => {} },
  });
  assert.deepEqual(await keeper.purgeTombstones(), { groups: 0, members: 0 }, 'exactly at the TTL is not "older than"');
  assert.equal(store.rows().groups.some((row) => row.id === edge.id), true);
});

// --- the process singleton ----------------------------------------------------------------------

test('the process replicator is null until it is configured, then one object serves every caller', () => {
  const mod = require('../lib/session-group-sync');
  mod.resetSessionGroupSync();
  assert.equal(mod.sessionGroupSync(), null, 'an unwired process has no replicator — and dials nothing');

  const store = machine('inst-a').store;
  const configured = mod.configureSessionGroupSync({
    store: () => store,
    sendToMachine: async () => ({ ok: true, result: { ok: true, applied: 0 } }),
    listMembers: () => [],
    localInstanceId: 'inst-a',
    log: { warn: () => {} },
  });
  assert.ok(configured);
  assert.equal(mod.sessionGroupSync(), configured, 'one instance per process');
  mod.resetSessionGroupSync();
  assert.equal(mod.sessionGroupSync(), null);
});
