'use strict';

// @test-inputs: ../lib/program/payload-program.js ../lib/migrations/v64-program-store.js

// The lane end-of-life stamp.
//
// The end of a lane lives in `program_lanes.ended_json` — a table the session row cannot see — so the
// payload value on the lane's row carries it: `ended: true`, plus `endedKept: true` while the
// lane's session sits in the keep window. The other half is what makes this safe to ship: an
// OPEN lane's value must keep the exact bytes it had before the key existed.
//
// Tier: unit. One in-memory core handle over the REAL program DDL (createProgramStore + ensureOnce), so
// the statement that stamps the field is the production one — including the three-branch UNION its
// column count has to satisfy.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { annotateProgramRows, programFieldFor, invalidateProgramCache } = require('../lib/program/payload-program');
const { createProgramStore } = require('../lib/storage/program-store');

const T1 = '2026-11-15T00:00:00.000Z';
const OPEN_DBS = [];

/**
 * One real program store, one program with an EM and three lanes: `lane-open` (untouched),
 * `lane-ending` (ended, closing) and `lane-kept` (ended, `keep_session: true`).
 */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  // The label JOIN reaches ctm_sessions on the SAME core handle — it is not part of the program DDL,
  // and without it the statement cannot even be prepared.
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  const programId = store.mutate('programCreate', {
    title: 'example program', emCtmSessionId: 'em1', charterJson: '{"goal_md":"g"}', createdAt: T1,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: 'em1', programId, role: 'em', ticketId: null, joinedAt: T1 });
  const ticketOf = (slug, sessionId) => store.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: sessionId, machineId: '', createdAt: T1,
  }).ticket_id;
  const tickets = {
    open: ticketOf('lane-open', 'tl1'),
    ending: ticketOf('lane-ending', 'tl2'),
    kept: ticketOf('lane-kept', 'tl3'),
  };
  for (const [sessionId, ticketId] of [['tl1', tickets.open], ['tl2', tickets.ending], ['tl3', tickets.kept]]) {
    store.mutate('programMemberUpsert', { ctmSessionId: sessionId, programId, role: 'tl', ticketId, joinedAt: T1 });
  }
  store.mutate('programLaneUpdate', {
    ticketId: tickets.ending, endedJson: JSON.stringify({ at: T1, close: { state: 'closed' } }), updatedAt: T1,
  });
  store.mutate('programLaneUpdate', {
    ticketId: tickets.kept, endedJson: JSON.stringify({ at: T1, keep_session: true }), updatedAt: T1,
  });
  return { db, programId, tickets };
}

test('an ended lane carries program.ended; a kept one carries endedKept too; an open lane carries neither', () => {
  const { db, programId, tickets } = world();
  // The pin rides members: the list below carries the program's EM row (`em1`, unpinned), so every
  // LOCAL member row of that program also gets `emPinned:false` on top of the pre-existing stamp.
  const open = { id: programId, label: 'example program', role: 'tl', ticketId: tickets.open, lane: 'lane-open', emSessionId: 'em1', emPinned: false };
  const rows = [{ id: 'em1' }, { id: 'tl1' }, { id: 'tl2' }, { id: 'tl3' }, { id: 'nobody' }];
  assert.strictEqual(annotateProgramRows(rows, { db }), rows, 'the same array comes back');

  // The OPEN lane keeps the pre-existing value key for key — no `ended`, no `endedKept`
  assert.deepStrictEqual(rows[1].program, open);
  assert.equal(Object.prototype.hasOwnProperty.call(rows[1].program, 'ended'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(rows[1].program, 'endedKept'), false);

  // an ended lane says so, and only its ENDING state (no keep window)
  assert.deepStrictEqual(rows[2].program, Object.assign({}, open, { ticketId: tickets.ending, lane: 'lane-ending', ended: true }));
  assert.equal(Object.prototype.hasOwnProperty.call(rows[2].program, 'endedKept'), false);

  // a lane inside its keep window says both
  assert.deepStrictEqual(rows[3].program, Object.assign({}, open, { ticketId: tickets.kept, lane: 'lane-kept', ended: true, endedKept: true }));

  // the EM row of a program that has ended lanes is NOT itself an ended lane
  assert.equal(rows[0].program.role, 'em');
  assert.equal(rows[0].program.ended, undefined);
  // ... and a non-member is still null, never an object
  assert.strictEqual(rows[4].program, null);
  db.close();
});

test('the ended flag rides the lane, not the session — a WORKER of an ended lane inherits it', () => {
  const { db, programId, tickets } = world();
  const rows = [{ id: 'w1', parentAgentSessionId: 'tl2' }];
  annotateProgramRows(rows, { db });
  assert.deepStrictEqual(rows[0].program, {
    id: programId, label: 'example program', role: 'tl', ticketId: tickets.ending, lane: 'lane-ending',
    emSessionId: 'em1', ended: true,
  });
  db.close();
});

test('a corrupt ended_json still means "ended" — it just cannot claim the keep', () => {
  const { db, programId, tickets } = world();
  db.prepare('UPDATE program_lanes SET ended_json = ? WHERE ticket_id = ?').run('{not json', tickets.open);
  invalidateProgramCache({ db });
  const row = programFieldFor('tl1', { db });
  assert.equal(row.ended, true, 'the write happened, so the lane has ended');
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'endedKept'), false, 'a corrupt record declares no keep');
  assert.equal(row.id, programId);
  db.close();
});

test('an ended lane of a machine-pooled program is stamped the same way on the member machine', () => {
  // The claim branch (a lane homed elsewhere) carries no local program_lanes row, so it must pad the
  // column with NULL: a claim can never speak for the home machine's end.
  const { db } = world();
  db.prepare(`INSERT INTO program_member_claims (ctm_session_id, program_id, ticket_id, role, label, lane_slug,
    charter_repos_json, member_revision, state, joined_at_ms, updated_at_ms, home_instance_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('tl-remote', 'prg-remote', 'tk-remote', 'tl', 'remote program', 'lane-remote', '[]', 1, 'active', 1, 1, 'box-home');
  invalidateProgramCache({ db });
  const row = programFieldFor('tl-remote', { db });
  assert.deepStrictEqual(row, {
    id: 'prg-remote', label: 'remote program', role: 'tl', ticketId: 'tk-remote', lane: 'lane-remote',
    home: 'box-home', emSessionId: null,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'ended'), false);
  db.close();
});

// ---------------------------------------------------------------------------------------------
// The EM-session stamp the payload value carries.
//
// The stamp names the program's EM session (`programs.em_ctm_session_id`) on a LOCAL
// membership row — the EM row and every TL row alike — so a phone card can draw its "Open main
// session" door without the EM's own row being on screen.
// A CLAIM row (the program is homed on another machine) stamps `emSessionId: null`: the claim
// table holds no EM id and inventing one would point the door at a session this machine never had.
// All of it rides the SAME single membership statement — the column is one more union column,
// never a second query (pinned below by a prepare count and by the two tests that already pin it).
// Nothing else about the value moves: the `ended`/`endedKept` halves above stay green, and the
// open-lane key set is exactly the pre-existing one plus `emSessionId`.
// ---------------------------------------------------------------------------------------------

test('a LOCAL membership row (em and tl alike) stamps the program\'s em_ctm_session_id', () => {
  const { db, programId, tickets } = world();
  const rows = [{ id: 'em1' }, { id: 'tl1' }, { id: 'tl2' }, { id: 'tl3' }];
  annotateProgramRows(rows, { db });
  assert.deepStrictEqual(rows[0].program, {
    id: programId, label: 'example program', role: 'em', ticketId: null, lane: null, emSessionId: 'em1', emPinned: false,
  });
  // Every TL row of the same program names the same EM — the lane slug/ticket differ, the EM id does not.
  assert.deepStrictEqual(rows.map((row) => row.program.emSessionId), ['em1', 'em1', 'em1', 'em1']);
  assert.strictEqual(rows[1].program.lane, 'lane-open');
  assert.strictEqual(rows[2].program.ticketId, tickets.ending);
  // ... and the ended-lane extras still ride on top of the new key.
  assert.deepStrictEqual(rows[3].program, {
    id: programId, label: 'example program', role: 'tl', ticketId: tickets.kept, lane: 'lane-kept',
    emSessionId: 'em1', ended: true, endedKept: true, emPinned: false,
  });
  // The EM id is a plain string, never a copy of the row object.
  assert.strictEqual(typeof rows[0].program.emSessionId, 'string');
  db.close();
});

test('a CLAIM row stamps emSessionId: null, and a question-ledger row only feeds the chip', () => {
  const { db, programId, tickets } = world();
  db.prepare(`INSERT INTO program_member_claims (ctm_session_id, program_id, ticket_id, role, label, lane_slug,
    charter_repos_json, member_revision, state, joined_at_ms, updated_at_ms, home_instance_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('tl-remote', 'prg-remote', 'tk-remote', 'tl', 'remote program', 'lane-remote', '[]', 1, 'active', 1, 1, 'box-home');
  // An open ledger row on a lane whose session is a LOCAL member: it must contribute a chip and no
  // membership of its own (its session_id is NULL in the statement).
  db.prepare(`INSERT INTO program_questions (id, ticket_id, question, default_choice, blocking, state, asked_at, due_at)
    VALUES (?,?,?,?,?,?,?,?)`).run('q_0000000000000001', tickets.open, 'ship it?', 'yes', 1, 'open', T1, T1);
  invalidateProgramCache({ db });

  const claim = programFieldFor('tl-remote', { db });
  assert.strictEqual(claim.emSessionId, null, 'a claim holds no EM id');
  assert.ok(Object.prototype.hasOwnProperty.call(claim, 'emSessionId'), 'the key is present, never omitted');
  assert.strictEqual(claim.home, 'box-home', 'the claim keeps its home machine');

  // The local EM is unaffected by the ledger row, and the ledger row is not a membership.
  const em = programFieldFor('em1', { db });
  assert.strictEqual(em.id, programId);
  assert.strictEqual(em.emSessionId, 'em1');
  assert.strictEqual(programFieldFor('q_0000000000000001', { db }), null, 'a ledger id is never a session stamp');

  // The chip it DOES feed still rides the same read as the membership.
  const rows = [{ id: 'tl1' }];
  annotateProgramRows(rows, { db });
  assert.deepStrictEqual(rows[0].program.question, { state: 'open', blocking: true });
  assert.strictEqual(rows[0].program.emSessionId, 'em1');
  db.close();
});

test('the emSessionId column costs no extra read — ONE statement per TTL window', () => {
  const { db } = world();
  // A counting facade over the real handle: `annotateProgramRows` resolves deps.db through
  // resolveProgramDb, so the SAME face object must be reused to hit the cache.
  let prepares = 0;
  const face = { prepare(sql) { prepares += 1; return db.prepare(sql); } };
  invalidateProgramCache({ db: face });
  const rows = [{ id: 'em1' }, { id: 'tl1' }, { id: 'nobody' }];
  annotateProgramRows(rows, { db: face });
  assert.strictEqual(prepares, 1, 'one membership statement for the whole list');
  annotateProgramRows([{ id: 'tl2' }], { db: face });
  assert.strictEqual(prepares, 1, 'a second list inside the TTL window costs no read');
  assert.strictEqual(programFieldFor('tl3', { db: face }).emSessionId, 'em1', 'still answered from the cache');
  assert.strictEqual(prepares, 1);
  db.close();
});

test('an open lane\'s stamp is the pre-existing key set plus emSessionId — nothing else moved', () => {
  const { db, programId, tickets } = world();
  const stamp = programFieldFor('tl1', { db });
  assert.deepStrictEqual(Object.keys(stamp).sort(),
    ['emSessionId', 'id', 'label', 'lane', 'role', 'ticketId'].sort());
  assert.deepStrictEqual(stamp, {
    id: programId, label: 'example program', role: 'tl', ticketId: tickets.open, lane: 'lane-open', emSessionId: 'em1',
  });
  db.close();
});
