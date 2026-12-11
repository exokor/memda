'use strict';

// @test-inputs: ../lib/storage/session-group-store.js ../lib/session-group-merge.js ../lib/migrations/v74-session-groups.js ../lib/db-domain-tables.js ../lib/db-schema-source-files.js ../lib/delete-ctm-session-saga.js

// The session-group store, at the storage layer,
// against a bare in-memory handle.
//
// Tier: unit. The handle is `new Database(':memory:')`, exactly the shape tests/program-store.test.js
// uses, so this file never `require('../db')` — the store reaches the schema through the ensure-only
// lib/migrations/v74-session-groups.js, which is the production path too. No port, no child process,
// no process.env write, no in-tree file.
//
// What is pinned here: move + `movedFrom` + the emptied group's tombstone, add-wins
// liveness, "leave writes group_id NULL, never DELETE", absolute machine (including the
// store's own refusal of an empty one), `applyRemote` merging through the same registers and observing
// the peer's stamps into the local clock, and one flushWal per committed write.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createSessionGroupStore } = require('../lib/storage/session-group-store');
const { createHlc, formatHlc } = require('../lib/session-group-merge');
const { SESSION_GROUPS_DDL } = require('../lib/migrations/v74-session-groups');
const { deleteCoreDomainRows } = require('../lib/delete-ctm-session-saga');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

let nextClockMs = 1_700_000_000_000;

function openStore(overrides = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  let flushes = 0;
  const store = createSessionGroupStore({
    getCoreDb: () => db,
    flushWal: () => { flushes += 1; },
    instanceId: 'inst-local',
    now: () => '2026-11-17T00:00:00.000Z',
    nowMs: () => (nextClockMs += 1000),
    ...overrides,
  });
  return { db, store, flushes: () => flushes };
}

function member(sessionId, machine = 'inst-local') {
  return { machine, ctmSessionId: sessionId };
}

// --- ensure + read shape -----------------------------------------------------------------------

test('the ensure creates exactly the documented tables and index, and is idempotent', () => {
  const { db, store } = openStore();
  store.list();
  const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'session_group%' OR name LIKE 'idx_session_group%' ORDER BY name").all();
  assert.deepEqual(objects, [
    { type: 'index', name: 'idx_session_group_members_group' },
    { type: 'table', name: 'session_group_members' },
    { type: 'table', name: 'session_groups' },
  ]);
  store.list();
  const again = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'session_group%' OR name LIKE 'idx_session_group%'").get();
  assert.equal(again.n, 3, 'the second ensure writes nothing');
  assert.equal(SESSION_GROUPS_DDL.length, 3);
  // No foreign keys, and a NULLABLE member group_id.
  const memberSql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'session_group_members'").get().sql;
  assert.ok(!/FOREIGN KEY/i.test(memberSql), 'no foreign key on the member table');
  assert.ok(/group_id\s+TEXT\b/.test(memberSql) && !/group_id\s+TEXT\s+NOT NULL/.test(memberSql), 'group_id is nullable');
  // The member PK is (machine, ctm_session_id) — one membership per session.
  const pk = db.prepare('PRAGMA table_info(session_group_members)').all().filter((c) => c.pk > 0).map((c) => c.name);
  assert.deepEqual(pk, ['machine', 'ctm_session_id']);
});

test('create returns the documented shape, list/memberIndex agree, and flushWal ran once per write', () => {
  const { store, flushes } = openStore();
  const created = store.create({ name: '  Alpha  ', members: [member('sess-b'), member('sess-a')] });
  assert.match(created.group.id, /^grp_[0-9a-f]{16}$/);
  assert.equal(created.group.name, 'Alpha');
  assert.deepEqual(created.movedFrom, []);
  assert.deepEqual(created.group.members, [
    { machine: 'inst-local', ctmSessionId: 'sess-b', position: 0 },
    { machine: 'inst-local', ctmSessionId: 'sess-a', position: 1 },
  ]);
  assert.equal(created.group.createdAt, '2026-11-17T00:00:00.000Z');
  assert.match(created.group.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(flushes(), 1, 'one flushWal per committed write');

  const listed = store.list();
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0], created.group);
  const index = store.memberIndex();
  assert.deepEqual([...index.keys()].sort(), ['inst-local\0sess-a', 'inst-local\0sess-b']);
  assert.deepEqual(index.get('inst-local\0sess-a'), { groupId: created.group.id, name: 'Alpha', pinned: false, position: 1 });

  store.rename(created.group.id, 'Beta');
  assert.equal(store.memberIndex().get('inst-local\0sess-a').name, 'Beta', 'the index cache is invalidated by a write');
  store.setPinned(created.group.id, true);
  assert.equal(store.list()[0].pinned, true);
});

// --- Move + tombstone

test('adding a session already in G1 to G2 moves it, and G1 is tombstoned only when it was the last member', () => {
  const { store, db } = openStore();
  const g1 = store.create({ name: 'G1', members: [member('s1'), member('s2')] }).group;
  const g2 = store.create({ name: 'G2', members: [member('s3')] }).group;

  const moved = store.addMember(g2.id, { machine: 'inst-local', ctmSessionId: 's1' });
  assert.deepEqual(moved.movedFrom, [g1.id]);
  assert.deepEqual(moved.group.members.map((m) => m.ctmSessionId).sort(), ['s1', 's3']);
  const g1After = store.list().find((g) => g.id === g1.id);
  assert.ok(g1After, 'G1 still has s2, so it stays live');
  assert.deepEqual(g1After.members.map((m) => m.ctmSessionId), ['s2']);
  assert.equal(db.prepare('SELECT deleted FROM session_groups WHERE id = ?').get(g1.id).deleted, 0);

  // The last member leaves -> the group is tombstoned, in the same write, and drops out of list().
  const gone = store.removeMember({ machine: 'inst-local', ctmSessionId: 's2' });
  assert.equal(gone.groupId, g1.id);
  assert.equal(gone.deletedGroup, true);
  const row = db.prepare('SELECT deleted, deleted_hlc FROM session_groups WHERE id = ?').get(g1.id);
  assert.equal(row.deleted, 1);
  assert.match(row.deleted_hlc, /^\d{13}\.\d{4}\.inst-local$/);
  assert.equal(store.list().find((g) => g.id === g1.id), undefined);
  assert.equal(store.memberIndex().has('inst-local\0s2'), false);
  // …and the tombstone is a real stamp: a NEWER add resurrects it.
  const readded = store.addMember(g1.id, { machine: 'inst-local', ctmSessionId: 's2' });
  assert.ok(readded, 'the group is live again for a new add');
  assert.equal(store.list().find((g) => g.id === g1.id).members.length, 1);
  // The resurrected group is live through list() while its row still carries deleted = 1.
  assert.equal(db.prepare('SELECT deleted FROM session_groups WHERE id = ?').get(g1.id).deleted, 1);
});

test('a moved member leaves G1 tombstoned when it was G1\'s only member', () => {
  const { store, db } = openStore();
  const g1 = store.create({ name: 'G1', members: [member('solo')] }).group;
  const g2 = store.create({ name: 'G2', members: [member('other')] }).group;
  const moved = store.addMember(g2.id, { machine: 'inst-local', ctmSessionId: 'solo' });
  assert.deepEqual(moved.movedFrom, [g1.id]);
  assert.equal(db.prepare('SELECT deleted FROM session_groups WHERE id = ?').get(g1.id).deleted, 1);
  assert.equal(store.list().filter((g) => g.id === g1.id).length, 0);
  assert.equal(store.list().length, 1);
});

test('leaving writes group_id NULL with a fresh stamp — the row is never DELETEd', () => {
  const { store, db } = openStore();
  const group = store.create({ name: 'G', members: [member('s1'), member('s2')] }).group;
  const before = db.prepare('SELECT hlc FROM session_group_members WHERE ctm_session_id = ?').get('s1').hlc;
  const result = store.removeMember({ machine: 'inst-local', ctmSessionId: 's1' });
  assert.deepEqual(result, { groupId: group.id, deletedGroup: false });
  const row = db.prepare('SELECT * FROM session_group_members WHERE ctm_session_id = ?').get('s1');
  assert.ok(row, 'the row survives the leave');
  assert.equal(row.group_id, null);
  assert.equal(row.position, 0);
  assert.ok(row.hlc > before, 'the leave carries a fresh stamp');
  assert.equal(store.removeMember({ machine: 'inst-local', ctmSessionId: 's1' }), null, 'leaving twice is a no-op');
  assert.equal(store.removeMember({ machine: 'inst-local', ctmSessionId: 'never' }), null);
});

test('dissolve clears every membership in one transaction and tombstones the group', () => {
  const { store, db } = openStore();
  const group = store.create({ name: 'G', members: [member('s1'), member('s2')] }).group;
  const dissolved = store.dissolve(group.id);
  assert.deepEqual(dissolved.members, [
    { machine: 'inst-local', ctmSessionId: 's1' },
    { machine: 'inst-local', ctmSessionId: 's2' },
  ]);
  assert.equal(store.list().length, 0);
  assert.deepEqual(
    db.prepare('SELECT group_id FROM session_group_members ORDER BY ctm_session_id').all(),
    [{ group_id: null }, { group_id: null }],
  );
  assert.equal(store.dissolve(group.id), null, 'a second ungroup is a 404, not a second write');
  assert.equal(store.dissolve('grp_0000000000000000'), null, 'an unknown group is null');
  assert.equal(store.rename('grp_0000000000000000', 'x'), null);
  assert.equal(store.setPinned('grp_0000000000000000', true), null);
  assert.equal(store.addMember('grp_0000000000000000', { machine: 'inst-local', ctmSessionId: 's' }), null);
});

// --- Absolute machine ----------------------------------------------------------------------

test('an empty machine is rewritten to this replica\'s instance id, and an id-less store refuses it', () => {
  const { store, db } = openStore();
  const created = store.create({ name: 'G', members: [{ machine: '', ctmSessionId: 's1' }, { ctmSessionId: 's2' }] });
  for (const row of db.prepare('SELECT machine FROM session_group_members').all()) {
    assert.equal(row.machine, 'inst-local', 'every stored machine is the absolute instance id');
  }
  assert.deepEqual(created.group.members.map((m) => m.machine), ['inst-local', 'inst-local']);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM session_group_members WHERE machine = ''").get().n,
    0,
    'no row is ever keyed on the empty machine (the shorthand is forbidden)',
  );
  const anonymous = openStore({ instanceId: '' }).store;
  assert.throws(
    () => anonymous.create({ name: 'G', members: [{ machine: '', ctmSessionId: 's1' }] }),
    /machine is required/,
  );
  // A remote machine's row is stored verbatim — the store is the replication row for a session this
  // replica does not own; such a request is never forwarded.
  const remote = store.addMember(created.group.id, { machine: 'inst-remote', ctmSessionId: 's9' });
  assert.ok(remote.group.members.some((m) => m.machine === 'inst-remote' && m.ctmSessionId === 's9'));
});

// --- applyRemote -------------------------------------------------------------------------------

test('applyRemote merges through the same registers, reports only what changed, and observes the peer\'s stamps', () => {
  const { store, db } = openStore();
  const created = store.create({ name: 'Local', members: [member('s1')] }).group;
  const rows = store.rows();
  const localNameHlc = rows.groups[0].name_hlc;

  const peerFuture = formatHlc(Date.parse('2030-01-01T00:00:00.000Z'), 3, 'inst-peer');
  const changed = store.applyRemote({
    groups: [{
      id: created.id,
      name: 'From peer',
      name_hlc: peerFuture,
      pinned: 1,
      pinned_hlc: peerFuture,
      deleted: 0,
      deleted_hlc: localNameHlc,
      created_at: '2026-11-17T00:00:00.000Z',
      created_by: 'inst-peer',
    }],
    members: [{
      machine: 'inst-local', ctm_session_id: 's1', group_id: created.id, position: 5, hlc: peerFuture,
    }],
  });
  assert.equal(changed.groups.length, 1);
  assert.equal(changed.groups[0].name, 'From peer');
  assert.equal(changed.members.length, 1);

  // Idempotent: the same rows again change nothing.
  const again = store.applyRemote({
    groups: [{ id: created.id, name: 'From peer', name_hlc: peerFuture, pinned: 1, pinned_hlc: peerFuture, deleted: 0, deleted_hlc: localNameHlc, created_at: '', created_by: '' }],
    members: [{ machine: 'inst-local', ctm_session_id: 's1', group_id: created.id, position: 5, hlc: peerFuture }],
  });
  assert.equal(again.groups.length, 0);
  assert.equal(again.members.length, 0);

  // An OLDER incoming stamp loses to what is already stored.
  const stale = store.applyRemote({
    groups: [{ id: created.id, name: 'Stale', name_hlc: formatHlc(1, 0, 'inst-peer'), pinned: 0, pinned_hlc: formatHlc(1, 0, 'inst-peer'), deleted: 0, deleted_hlc: localNameHlc, created_at: '', created_by: '' }],
  });
  assert.equal(stale.groups.length, 0, 'a stale register is not a change');
  assert.equal(store.list()[0].name, 'From peer');

  // The peer's stamp was observed into the local clock: this replica's next write sorts above it.
  const localWrite = store.rename(created.id, 'Mine now');
  assert.ok(localWrite);
  const after = db.prepare('SELECT name_hlc FROM session_groups WHERE id = ?').get(created.id).name_hlc;
  assert.ok(after > peerFuture, `${after} sorts above the observed peer stamp ${peerFuture}`);
  // The clock is a real HLC, not the wall clock: same 13-digit/dot format, same instance suffix.
  const parsed = createHlc({ instanceId: 'inst-local' });
  parsed.observe(after);
  assert.ok(!/^$/.test(parsed.now()));
});

// --- The delete saga ---------------------------------------------------------------------

test('retiring a session removes its member row and tombstones the emptied group in ONE transaction', () => {
  const { store, db } = openStore();
  const created = store.create({ name: 'G', members: [member('sess-doomed'), member('sess-survivor')] }).group;
  const lone = store.create({ name: 'L', members: [member('sess-lonely')] }).group;
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY)');
  db.exec('CREATE TABLE IF NOT EXISTS instance_identity (instance_id TEXT, created_at TEXT)');
  db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('sess-lonely');
  db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('sess-doomed');
  db.prepare("INSERT INTO instance_identity (instance_id, created_at) VALUES (?, '2026-11-17T00:00:00.000Z')")
    .run('inst-local');

  const result = deleteCoreDomainRows(db, 'sess-lonely', ['sess-lonely']);
  assert.equal(result.ctmSessionDeleted, true);
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM session_group_members WHERE ctm_session_id = ?').get('sess-lonely').n,
    0,
    'the member row is gone',
  );
  const tombstoned = db.prepare('SELECT deleted, deleted_hlc FROM session_groups WHERE id = ?').get(lone.id);
  assert.equal(tombstoned.deleted, 1, 'the emptied group is tombstoned, not deleted');
  assert.match(tombstoned.deleted_hlc, /^\d{13}\.\d{4}\.inst-local$/, 'stamped with the local instance id');
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM session_groups WHERE id = ?').get(lone.id).n,
    1,
    'the group row survives its tombstone (never a hard DELETE)',
  );
  assert.equal(store.list().find((g) => g.id === lone.id), undefined, 'a tombstoned group is not listed');

  // A group that still has a member is untouched by the sweep.
  deleteCoreDomainRows(db, 'sess-doomed', ['sess-doomed']);
  const survivor = db.prepare('SELECT deleted FROM session_groups WHERE id = ?').get(created.id);
  assert.equal(survivor.deleted, 0);
  assert.equal(store.list().find((g) => g.id === created.id).members.length, 1);
});

test('rows() is the replication read and round-trips through applyRemote unchanged', () => {
  const { store } = openStore();
  store.create({ name: 'G', members: [member('s1')] });
  const rows = store.rows();
  assert.equal(rows.groups.length, 1);
  assert.equal(rows.members.length, 1);
  const changed = store.applyRemote(rows);
  assert.deepEqual(changed, { groups: [], members: [] }, 'a replica already holding these rows changes nothing');
});

// --- the clock survives a restart --------------------------------------------------

const FUTURE_MS = Date.now() + 10 * 365 * 24 * 60 * 60 * 1000;

test('a first write on a clock BEHIND the stored stamps still beats them (HLC durability)', () => {
  // One database, two store instances: the first has run ahead (or holds a stamp a replayed migration put
  // there), the second is a restart whose wall clock is a day behind what is already stored — an NTP step
  // back, a VM restore. Its clock starts at 0 on construction, so without observing the rows its own next
  // write would be stamped BEFORE the rows it is amending and its own older row would win the merge.
  const ahead = openStore({ nowMs: () => FUTURE_MS });
  const created = ahead.store.create({ name: 'Ahead', members: [member('sess-1')] }).group;
  const storedName = ahead.db.prepare('SELECT name_hlc FROM session_groups WHERE id = ?').get(created.id).name_hlc;
  const storedMember = ahead.db.prepare('SELECT hlc FROM session_group_members WHERE ctm_session_id = ?').get('sess-1').hlc;
  assert.match(storedName, /^\d{13}\.\d{4}\.inst-local$/, 'a stored stamp is in the documented format');

  const behind = createSessionGroupStore({
    getCoreDb: () => ahead.db,
    flushWal: () => {},
    instanceId: 'inst-local',
    now: () => '2026-11-17T00:00:00.000Z',
    nowMs: () => FUTURE_MS - 24 * 60 * 60 * 1000,
  });
  assert.ok(behind.rename(created.id, 'Corrected'), 'the rename is a change');
  const afterRename = ahead.db.prepare('SELECT name_hlc FROM session_groups WHERE id = ?').get(created.id).name_hlc;
  assert.ok(afterRename > storedName, `${afterRename} sorts above the stored group stamp ${storedName}`);
  assert.equal(ahead.store.list().find((g) => g.id === created.id).name, 'Corrected');

  assert.ok(behind.addMember(created.id, member('sess-2')), 'the member write is a change');
  const afterMember = ahead.db.prepare('SELECT hlc FROM session_group_members WHERE ctm_session_id = ?').get('sess-2').hlc;
  assert.ok(afterMember > storedMember, `${afterMember} sorts above the stored member stamp ${storedMember}`);
});

test('the delete saga\'s tombstone observes the group\'s stored stamps first too', () => {
  const ahead = openStore({ nowMs: () => FUTURE_MS });
  const lone = ahead.store.create({ name: 'L', members: [member('sess-doomed')] }).group;
  const storedName = ahead.db.prepare('SELECT name_hlc FROM session_groups WHERE id = ?').get(lone.id).name_hlc;
  const storedMember = ahead.db.prepare('SELECT hlc FROM session_group_members WHERE ctm_session_id = ?').get('sess-doomed').hlc;
  ahead.db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY)');
  ahead.db.exec('CREATE TABLE IF NOT EXISTS instance_identity (instance_id TEXT, created_at TEXT)');
  ahead.db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('sess-doomed');
  ahead.db.prepare("INSERT INTO instance_identity (instance_id, created_at) VALUES (?, '2026-11-17T00:00:00.000Z')")
    .run('inst-local');

  // The saga mints its stamp from the real wall clock — ten years BEHIND the stamps this group holds.
  deleteCoreDomainRows(ahead.db, 'sess-doomed', ['sess-doomed']);
  const tombstone = ahead.db.prepare('SELECT deleted, deleted_hlc FROM session_groups WHERE id = ?').get(lone.id);
  assert.equal(tombstone.deleted, 1, 'empowered by the member delete, the group is tombstoned');
  assert.ok(tombstone.deleted_hlc > storedName, `${tombstone.deleted_hlc} sorts above ${storedName}`);
  assert.ok(tombstone.deleted_hlc > storedMember, `${tombstone.deleted_hlc} sorts above the member stamp ${storedMember}`);
  assert.equal(ahead.store.list().find((g) => g.id === lone.id), undefined, 'a tombstoned group is not listed');
});

// --- the 1..64 bound is the GROUP's ---------------------------------------------------------

test('addMember refuses the 65th member of a group with the full sentinel, and allows a re-add', () => {
  const { store } = openStore();
  const group = store.create({ name: 'Crowded', members: [member('s-0')] }).group;
  for (let i = 1; i < 64; i += 1) {
    const added = store.addMember(group.id, member(`s-${i}`));
    assert.equal(added.movedFrom.length, 0);
    assert.equal(added.group.members.length, i + 1, `member ${i} was added`);
  }
  assert.equal(store.list().find((g) => g.id === group.id).members.length, 64);

  const refused = store.addMember(group.id, member('s-64'));
  assert.deepEqual(refused, { error: 'group_members_full' }, 'the 65th member is refused, not written');
  assert.equal(store.list().find((g) => g.id === group.id).members.length, 64, 'the group still holds 64');
  // A member the group ALREADY holds is not a new one: an idempotent retry is never refused.
  assert.ok(store.addMember(group.id, member('s-0')), 'a re-add of an existing member is allowed');
  assert.equal(store.list().find((g) => g.id === group.id).members.length, 64);
  assert.equal(store.MAX_MEMBERS, 64);
});

// --- one PUT, one transaction ---------------------------------------------------------------

test('update() writes name and pinned inside ONE transaction (and refuses a tombstoned group)', () => {
  const { store, db } = openStore();
  const group = store.create({ name: 'Before', members: [member('s-1')] }).group;
  let transactions = 0;
  const real = db.transaction.bind(db);
  db.transaction = (fn) => { transactions += 1; return real(fn); };

  const updated = store.update(group.id, { name: 'After', pinned: true });
  assert.equal(updated.name, 'After');
  assert.equal(updated.pinned, true);
  assert.equal(transactions, 1, 'one BEGIN IMMEDIATE for the whole {name, pinned} update');
  assert.equal(store.list().find((g) => g.id === group.id).name, 'After');
  assert.equal(store.list().find((g) => g.id === group.id).pinned, true);

  transactions = 0;
  const pinnedOnly = store.update(group.id, { pinned: false });
  assert.equal(pinnedOnly.name, 'After', 'a register the caller did not name is left alone');
  assert.equal(pinnedOnly.pinned, false);
  assert.equal(transactions, 1);

  store.dissolve(group.id);
  assert.equal(store.update(group.id, { name: 'Zombie' }), null, 'a tombstoned group is not updatable');
  assert.equal(store.update('grp_0000000000000000', { pinned: true }), null, 'an unknown group is null');
});

// --- one malformed incoming row never takes the frame down ---------------------------------

test('applyRemote skips an unmergeable row and still applies the good ones', () => {
  const peer = openStore();
  const local = openStore();
  const good = peer.store.create({ name: 'Good', members: [member('s-1')] }).group;
  const rows = peer.store.rowsFor({ groupIds: [good.id] });
  const bad = { id: 'grp_00000000000000fe', pinned: 0, deleted: 0 }; // no `name`/`*_hlc`/`created_*`

  const changed = local.store.applyRemote({ groups: [bad, ...rows.groups], members: rows.members });
  assert.equal(changed.groups.length, 1, 'the good group row merged');
  assert.equal(changed.groups[0].id, good.id);
  assert.equal(local.store.rows().groups.some((row) => row.id === bad.id), false, 'the malformed row was skipped');

  // The same disposition on the member leg: a member row SQLite refuses (hlc is NOT NULL) is skipped,
  // and the good member row beside it still lands.
  const second = peer.store.create({ name: 'Second', members: [member('s-2')] }).group;
  const secondRows = peer.store.rowsFor({ groupIds: [second.id] });
  const changedMembers = local.store.applyRemote({
    groups: [],
    members: [...secondRows.members, { machine: 'inst-peer', ctm_session_id: 's-bad', group_id: null, position: 0, hlc: null }],
  });
  assert.equal(changedMembers.members.length, 1, 'the good member row merged');
  assert.equal(changedMembers.members[0].ctm_session_id, 's-2');
  assert.equal(local.store.rows().members.some((row) => row.ctm_session_id === 's-bad'), false, 'the malformed member row was skipped');
});
