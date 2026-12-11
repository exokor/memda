'use strict';

// @test-inputs: ../lib/program/program-ops.js ../lib/program/lane-rebind.js ../lib/program/store-read.js ../lib/program/grants.js ../lib/program/staffing.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v66-program-peer.js ../lib/db-domain-tables.js

// A lifecycle event ends a session's ROLE mail.
//
//   - program end leaves no pending program-scoped row for any of its member or lane sessions —
//          including a legacy row whose `program_id` is null and whose payload names the program. A
//          pending `session.ask` to a member, and a row belonging to ANOTHER program, are untouched.
//   - after a rebind the previous holder's pending rows for THAT lane are
//          `target_gone` / `lane_rebound`; its release notice and the new holder's rows are untouched,
//          and so is a row to the previous holder about a different lane or program.
//   - the program-end unwatch notices still enqueue (after the cancel) and stay `pending`.
//
// Tier: unit. The real lib/storage/program-store.js over an in-memory better-sqlite3 handle, injected
// clock, no port, no child process, no process.env write, no require('../db'), no lib/api-router.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { endProgram, startProgram, laneEnd, adoptSession } = require('../lib/program/program-ops');
const { createGrants } = require('../lib/program/grants');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// This file tests the close mechanics, not the lane-end evidence gate.
let savedLaneEndGate;
test.before(() => {
  savedLaneEndGate = process.env.CTM_PROGRAM_LANE_END_GATE;
  process.env.CTM_PROGRAM_LANE_END_GATE = '0';
});
test.after(() => {
  if (savedLaneEndGate === undefined) delete process.env.CTM_PROGRAM_LANE_END_GATE;
  else process.env.CTM_PROGRAM_LANE_END_GATE = savedLaneEndGate;
});

const EM = 'sess-em';
const OLD = 'sess-old'; // the lane's holder — the session whose role mail a lifecycle event ends
const NEW = 'sess-new'; // the session a rebind hands the lane to
const T1 = '2026-11-15T00:00:00.000Z';

/**
 * The fixture wrinkle. v64's DDL declares `program_events.program_id TEXT NOT NULL`, but a census
 * found live rows that carry no program id at all: `CREATE TABLE IF NOT EXISTS` never revisits a
 * table created before that clause existed, so an older database keeps the null-tolerant shape. The
 * fixture rebuilds the table that way (same columns, same index) after the store's ensure — the very
 * shape the role-mail sweep has to tolerate — so a NULL-program_id row can be written at all.
 */
function allowProgramLessEventRows(db) {
  db.exec('DROP TABLE program_events');
  db.exec(`CREATE TABLE program_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      program_id TEXT,
      target_ctm_session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','delivered','target_gone')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at_ms INTEGER NOT NULL,
      lease_owner TEXT, lease_expires_at_ms INTEGER,
      last_error TEXT,
      created_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER
    );
    CREATE INDEX program_events_due ON program_events(state, next_retry_at_ms);`);
}

/** One program with the EM as its member, plus the deps every op needs (the shape program-end.test.js uses). */
function openWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  allowProgramLessEventRows(db);
  const mutate = store.mutate;
  const programId = mutate('programCreate', {
    title: 'prog-mail', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}', createdAt: T1,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: T1 });
  const deps = {
    db,
    mutate,
    now: () => new Date(T1),
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    sessionExists: (id) => [EM, OLD, NEW].includes(id),
    grants: createGrants({ store: mutate, db: () => db, now: () => Date.parse(T1) }),
  };
  return { db, store, deps, programId, mutate };
}

/** One lane bound to OLD, with OLD's membership row — the sweep's target set is members ∪ lanes. */
function addLane(world, { sessionId = OLD, slug = 'lane-a' } = {}) {
  const lane = world.mutate('programLaneCreate', {
    programId: world.programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: sessionId, createdAt: T1,
  });
  world.mutate('programMemberUpsert', {
    ctmSessionId: sessionId, programId: world.programId, role: 'tl', ticketId: lane.ticket_id, joinedAt: T1,
  });
  return lane.ticket_id;
}

/** A second program on the same handle — the "another program's rows are untouched" control. */
function addOtherProgram(world) {
  return world.mutate('programCreate', {
    title: 'prog-other', emCtmSessionId: 'sess-other-em', charterJson: '{}', createdAt: T1,
  }).id;
}

/**
 * One raw `program_events` row. Written by hand (never through `programEventEnqueue`, which requires a
 * program id) so the legacy null-program_id shape the sweep handles can exist in the fixture.
 */
function insertEvent(db, { programId, target, kind, payload = {}, state = 'pending' }) {
  const info = db.prepare(`INSERT INTO program_events
      (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms, created_at_ms, delivered_at_ms)
      VALUES (?, ?, ?, ?, ?, 0, 1, 1, NULL)`)
    .run(programId, target, kind, JSON.stringify(payload), state);
  return Number(info.lastInsertRowid);
}

const rowOf = (db, id) => db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);

function assertSettled(db, id, reason) {
  const row = rowOf(db, id);
  assert.equal(row.state, 'target_gone', `event ${id} must be settled`);
  assert.equal(row.last_error, reason, `event ${id} must carry the reason`);
  assert.equal(row.lease_owner, null, 'and release the lease');
  assert.equal(row.lease_expires_at_ms, null);
}

function assertPending(db, id) {
  assert.equal(rowOf(db, id).state, 'pending', `event ${id} must still be pending`);
}

// --- program end ---------------------------------------------------------------------------------

test('program end settles the role mail of its member and lane sessions — even a row with no program_id', async () => {
  const w = openWorld();
  const ticketId = addLane(w);
  const otherProgramId = addOtherProgram(w);
  const ev = (args) => insertEvent(w.db, args);

  // The pre-existing cancel reaches this one (its own program_id names the program).
  const byProgramId = ev({ programId: w.programId, target: OLD, kind: 'lane.stage', payload: { n: 1 } });
  // The second pass: a legacy row with NO program id whose payload names the program, to a lane session…
  const laneRow = ev({ programId: null, target: OLD, kind: 'lane.message', payload: { program_id: w.programId, text: 'go' } });
  // …and to the EM itself (`programId` spelling).
  const emRow = ev({ programId: null, target: EM, kind: 'lane.question', payload: { programId: w.programId } });
  // Session kinds are addressed to a session, not a role, and carry the ask sentinel — never swept.
  const ask = ev({ programId: 'session-asks', target: OLD, kind: 'session.ask', payload: { ask_id: 'a1' } });
  const reply = ev({ programId: 'session-asks', target: OLD, kind: 'session.reply', payload: { ask_id: 'a1' } });
  // A row naming a DIFFERENT program is not this program's mail.
  const otherProgram = ev({ programId: null, target: OLD, kind: 'lane.message', payload: { program_id: otherProgramId } });

  await laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed', reason: 'done' }, w.deps);
  const ended = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'all lanes ended' }, w.deps);

  assert.equal(ended.already_ended, false);
  assert.deepEqual(ended.released.errors, [], 'a clean end reports no release failure');
  for (const id of [byProgramId, laneRow, emRow]) assertSettled(w.db, id, 'program_ended');
  for (const id of [ask, reply, otherProgram]) assertPending(w.db, id);
  assert.equal(ended.released.events_cancelled, 3, 'the two passes report every settled row once');
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM program_events WHERE state = 'pending'").get().n, 3,
    'exactly the ask, the reply and the other program\'s row are left');
});

// --- rebind --------------------------------------------------------------------------------------

test('a rebind settles the previous holder\'s pending rows for that lane — and only those', async () => {
  const w = openWorld();
  const ticketId = addLane(w);
  const otherProgramId = addOtherProgram(w);
  const ev = (args) => insertEvent(w.db, args);

  // Lane-scoped for THIS lane: a row whose payload names the ticket.
  const thisLane = ev({ programId: w.programId, target: OLD, kind: 'lane.message', payload: { ticket_id: ticketId, text: 'go' } });
  // The two kinds that name no lane are settled "for this program" too.
  const ruling = ev({ programId: w.programId, target: OLD, kind: 'ruling.changed', payload: {} });
  const watchdog = ev({ programId: w.programId, target: OLD, kind: 'watchdog.alert', payload: { ticket_id: 'T-other-lane' } });
  // Controls: another lane, the new holder, a session kind, and another program.
  const otherLane = ev({ programId: w.programId, target: OLD, kind: 'lane.message', payload: { ticket_id: 'T-other-lane' } });
  const newHolder = ev({ programId: w.programId, target: NEW, kind: 'lane.message', payload: { ticket_id: ticketId } });
  const sessionKind = ev({ programId: 'session-asks', target: OLD, kind: 'session.reply', payload: { ask_id: 'a1' } });
  const otherProgram = ev({ programId: otherProgramId, target: OLD, kind: 'lane.message', payload: { ticket_id: ticketId } });

  const result = await adoptSession({
    callerSessionId: EM, ticket_id: ticketId, ctm_session_id: NEW, reason: 'keep the original',
  }, w.deps);

  assert.equal(result.rebound, true);
  assert.equal(result.previous_ctm_session_id, OLD);
  for (const id of [thisLane, ruling, watchdog]) assertSettled(w.db, id, 'lane_rebound');
  for (const id of [otherLane, newHolder, sessionKind, otherProgram]) assertPending(w.db, id);

  // The one message the old holder is still owed: the release notice itself, enqueued after the sweep.
  const notices = w.db.prepare(`SELECT * FROM program_events
      WHERE kind = 'lane.message' AND target_ctm_session_id = ? AND state = 'pending' ORDER BY id ASC`).all(OLD);
  const release = notices.filter((row) => String(JSON.parse(row.payload_json).text || '').includes('was rebound'));
  assert.equal(release.length, 1, 'the release notice survives the sweep and stays pending');
  assert.equal(release[0].program_id, w.programId);
  const fresh = w.db.prepare(`SELECT * FROM program_events
      WHERE kind = 'lane.message' AND target_ctm_session_id = ? ORDER BY id ASC`).all(NEW);
  const told = fresh.filter((row) => String(JSON.parse(row.payload_json).text || '').includes('made you the TL'));
  assert.equal(told.length, 1, 'the new holder is told exactly once');
  assert.equal(told[0].state, 'pending');
  assert.equal(fresh.length, 2, 'and its own pending row was left alone');
});

// --- unwatch notices -----------------------------------------------------------------------------

test('the program-end unwatch notices still enqueue after the cancel and stay pending', async () => {
  const w = openWorld();
  w.mutate('programWatchAdd', { programId: w.programId, ctmSessionId: 'sess-w1', ownerQuote: 'watch this session', addedAt: T1 });

  const ended = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, w.deps);

  assert.equal(ended.released.watches_removed, 1);
  const notices = w.db.prepare("SELECT * FROM program_events WHERE kind = 'program.unwatch' ORDER BY id ASC").all();
  assert.equal(notices.length, 1, 'one notice per live watch, written after the sweep');
  assert.equal(notices[0].program_id, w.programId);
  assert.equal(notices[0].target_ctm_session_id, 'sess-w1');
  assert.equal(notices[0].state, 'pending', 'the unwatch notice is the row allowed after the cancel');
});

// --- the role-mail sweep is idempotent and leaves a delivered row's history alone ----------------------

test('a delivered row is never rewritten, and a second end settles nothing more', async () => {
  const w = openWorld();
  const delivered = insertEvent(w.db, { programId: w.programId, target: EM, kind: 'lane.stage', payload: {} });
  w.db.prepare("UPDATE program_events SET state = 'delivered', delivered_at_ms = 42 WHERE id = ?").run(delivered);

  const first = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, w.deps);
  const second = await startProgram({ callerSessionId: EM, title: 'prog-mail-2' }, w.deps);

  assert.equal(first.released.events_cancelled, 0, 'a delivered row is not re-settled');
  const row = rowOf(w.db, delivered);
  assert.equal(row.state, 'delivered');
  assert.equal(row.delivered_at_ms, 42, 'the delivery timestamp is untouched');
  assert.notEqual(second.program_id, w.programId, 'the same session may start a fresh program');
});
