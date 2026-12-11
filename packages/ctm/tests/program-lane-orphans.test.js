'use strict';

// @test-inputs: ../lib/program/lane-orphans.js ../lib/program/store-read.js ../lib/storage/program-store.js

// the orphan readers — `laneOrphans` (what the board's `lane_duplicate` alert is built from) and
// `laneReboundFor` (the lane a ticketless TL's `lane_rebound` refusal names).
//
// The rule under test, verbatim: a lane that is un-ended and LOCAL has an orphan for every
// DISTINCT session that reported on its ticket, is not the bound session, is still a ticketless TL of
// the same program, and is still live / parked / deferred. Everything unknown (no liveness reader, a
// reader that refuses, a remote lane, an exited/closed session) is NOT an orphan — a false alert would
// send the EM to repair a lane that is fine.
//
// Tier: unit. In-memory better-sqlite3 handle driven through the real store, like
// tests/program-board.test.js / tests/program-report.test.js; no port, no child process, no
// process.env write. The test stubs the fs readers to throw inside the test body only.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { getLane, getMember } = require('../lib/program/store-read');
const { laneOrphans, laneReboundFor } = require('../lib/program/lane-orphans');
const { laneLiveness } = require('../lib/program/lane-liveness');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const AT = '2026-11-15T10:00:00.000Z';
const A = 'sess-a';
const B = 'sess-b';
const C = 'sess-c';

/**
 * One program with two lanes: `ticketId` (bound to B, with a report from A at 10:01 and one from C at
 * 10:03) and `otherTicketId` (a plain lane, unused by an orphan). A's member row is the shape the
 * re-seat left behind — role 'tl', ticket_id NULL. Invented ids only, like every other program test.
 */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{}', createdAt: AT,
  }).id;
  const otherProgramId = store.mutate('programCreate', {
    slug: 'prog-two', title: 'Program Two', emCtmSessionId: 'sess-em-2', charterJson: '{}', createdAt: AT,
  }).id;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: null, createdAt: AT,
  }).ticket_id;
  // The ONE binding writer — the lane moves from NULL to B the way the EM's rebind will.
  store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId: B, updatedAt: AT });
  store.mutate('programMemberUpsert', { ctmSessionId: B, programId, role: 'tl', ticketId, joinedAt: AT });
  store.mutate('programReportAppend', {
    ticketId, ctmSessionId: A, state: 'progress', summary: 'A was here', at: '2026-11-15T10:01:00.000Z',
  });
  store.mutate('programReportAppend', {
    ticketId, ctmSessionId: C, state: 'progress', summary: 'C was here too', at: '2026-11-15T10:03:00.000Z',
  });
  // The orphan shape: a TL with no ticket of the same program.
  store.mutate('programMemberUpsert', { ctmSessionId: A, programId, role: 'tl', ticketId: null, joinedAt: AT });
  store.mutate('programMemberUpsert', { ctmSessionId: C, programId, role: 'tl', ticketId: null, joinedAt: AT });
  const lane = () => getLane(db, ticketId);
  const memberOf = (id) => getMember(db, id);
  return { db, store, programId, otherProgramId, ticketId, lane, memberOf };
}

/** The two live sessions the fixture knows about; anything else is absent from the runtime map. */
function sessions(map) {
  return { laneLiveness: (id) => laneLiveness(map[String(id)]) };
}

const LIVE = { [A]: { ptyProcess: {} }, [B]: { ptyProcess: {} }, [C]: { ptyProcess: {} } };

test('laneOrphans: a live ticketless TL that reported earlier is an orphan, newest report first', () => {
  const w = world();
  const orphans = laneOrphans(w.db, w.lane(), sessions(LIVE));
  assert.deepEqual(orphans, [
    { ctm_session_id: C, liveness: 'live', last_report_at: '2026-11-15T10:03:00.000Z' },
    { ctm_session_id: A, liveness: 'live', last_report_at: '2026-11-15T10:01:00.000Z' },
  ], 'ordered by last_report_at DESC; the bound session B is never its own orphan');
});

test('laneOrphans: parked and deferred count — absent, exited and closed do not', () => {
  const w = world();
  const parked = sessions({ [A]: { _restoreDeferred: true, _lifecycleState: 'parked', _parkedAt: 1 } });
  assert.deepEqual(laneOrphans(w.db, w.lane(), parked), [
    { ctm_session_id: A, liveness: 'parked', last_report_at: '2026-11-15T10:01:00.000Z' },
  ], 'a parked session is asleep, not gone — it is still listed with its own state');
  const deferred = sessions({ [A]: { _restoreDeferred: true } });
  assert.equal(laneOrphans(w.db, w.lane(), deferred)[0].liveness, 'deferred');
  // Only the BOUND session is in the runtime map: A and C are absent from it, so neither alerts.
  const absent = sessions({ [B]: { ptyProcess: {} } });
  assert.deepEqual(laneOrphans(w.db, w.lane(), absent), [], 'an absent session is not an orphan');
  // A reader that answers null (or nothing at all) is the same "unknown": never an alert.
  assert.deepEqual(laneOrphans(w.db, w.lane(), { laneLiveness: () => null }), []);
});

test('laneOrphans: the ledger status vetoes exited/closed, and never a mere idle', () => {
  const w = world();
  for (const status of ['exited', 'closed']) {
    assert.deepEqual(
      laneOrphans(w.db, w.lane(), { ...sessions(LIVE), sessionStatusFor: () => status }),
      [],
      `a ${status} session is gone whatever the runtime map says`,
    );
  }
  assert.equal(
    laneOrphans(w.db, w.lane(), { ...sessions(LIVE), sessionStatusFor: () => 'idle' }).length, 2,
    'idle is not a veto — the session is still there',
  );
  assert.equal(laneOrphans(w.db, w.lane(), sessions(LIVE)).length, 2, 'no status reader keeps both');
});

test('laneOrphans: unknown liveness, an ended lane, a remote lane and a plain lane alert nobody', () => {
  const w = world();
  assert.deepEqual(laneOrphans(w.db, w.lane(), {}), [], 'no laneLiveness dep -> liveness is unknown, never alert');
  const ended = { ...w.lane(), ended: { at: AT, by: 'tl', outcome: 'dropped' } };
  assert.deepEqual(laneOrphans(w.db, ended, sessions(LIVE)), [], 'an ended lane has no live holder to worry about');
  const remote = { ...w.lane(), machineId: 'm-sib' };
  assert.deepEqual(laneOrphans(w.db, remote, sessions(LIVE)), [], 'a lane on another machine is not classified here');
  const plain = { ...w.lane(), ticketId: 'lane_missing' };
  assert.deepEqual(laneOrphans(w.db, plain, sessions(LIVE)), [], 'a ticket that never reported has no orphan');
});

test('laneOrphans: a member row that holds a ticket, or belongs to another program, is not an orphan', () => {
  const w = world();
  w.store.mutate('programMemberUpsert', { ctmSessionId: A, programId: w.programId, role: 'tl', ticketId: 'lane_somewhere', joinedAt: AT });
  assert.deepEqual(laneOrphans(w.db, w.lane(), sessions(LIVE)), [
    { ctm_session_id: C, liveness: 'live', last_report_at: '2026-11-15T10:03:00.000Z' },
  ], 'A holds a ticket again — it is not an orphan any more');
  w.store.mutate('programMemberUpsert', { ctmSessionId: C, programId: w.otherProgramId, role: 'tl', ticketId: null, joinedAt: AT });
  assert.deepEqual(laneOrphans(w.db, w.lane(), sessions(LIVE)), [], 'a TL of ANOTHER program is not this lane\'s orphan');
  w.store.mutate('programMemberUpsert', { ctmSessionId: A, programId: w.programId, role: 'em', ticketId: null, joinedAt: AT });
  assert.deepEqual(laneOrphans(w.db, w.lane(), sessions(LIVE)), [], 'role em is not a ticketless TL');
});

test('laneOrphans: the bound session is never its own orphan, even after it reported on the lane', () => {
  const w = world();
  w.store.mutate('programReportAppend', {
    ticketId: w.ticketId, ctmSessionId: B, state: 'progress', summary: 'B reported too', at: '2026-11-15T10:05:00.000Z',
  });
  const ids = laneOrphans(w.db, w.lane(), sessions(LIVE)).map((orphan) => orphan.ctm_session_id);
  assert.deepEqual(ids, [C, A], 'B is the bound session — it is the lane, not an orphan of it');
});

test('laneReboundFor: a ticketless TL whose newest report names a lane bound to another session', () => {
  const w = world();
  assert.deepEqual(laneReboundFor(w.db, w.memberOf(A)), {
    ticket_id: w.ticketId, slug: 'lane-one', bound_ctm_session_id: B,
  });
  // The newest report wins: after A reports on the OTHER lane, the rebind names that lane.
  const other = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-two', title: 'Lane Two', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: null, createdAt: AT,
  }).ticket_id;
  w.store.mutate('programLaneRebind', { ticketId: other, expectedCtmSessionId: null, ctmSessionId: C, updatedAt: AT });
  w.store.mutate('programReportAppend', { ticketId: other, ctmSessionId: A, state: 'progress', summary: 'newest', at: '2026-11-15T10:09:00.000Z' });
  assert.deepEqual(laneReboundFor(w.db, w.memberOf(A)), { ticket_id: other, slug: 'lane-two', bound_ctm_session_id: C });
});

test('laneReboundFor: every other shape returns null, so today\'s refusal stands', () => {
  const w = world();
  assert.equal(laneReboundFor(w.db, w.memberOf(B)), null, 'a member that still holds its ticket is not an orphan');
  assert.equal(laneReboundFor(w.db, { ctmSessionId: A, programId: w.programId, role: 'em', ticketId: null }), null, 'role em');
  assert.equal(laneReboundFor(w.db, null), null, 'no member row at all');
  assert.equal(laneReboundFor(w.db, { ctmSessionId: 'sess-never-reported', programId: w.programId, role: 'tl', ticketId: null }), null,
    'a ticketless TL that never reported has no lane to name');
  assert.equal(laneReboundFor(w.db, { ctmSessionId: A, programId: w.otherProgramId, role: 'tl', ticketId: null }), null,
    'the newest report\'s lane belongs to another program');
  // A lane that is un-ended but still bound to THIS session is not a rebind.
  w.store.mutate('programLaneRebind', { ticketId: w.ticketId, expectedCtmSessionId: B, ctmSessionId: A, updatedAt: AT });
  assert.equal(laneReboundFor(w.db, w.memberOf(A)), null, 'bound to A already: nothing was taken from it');
  // A lane that has ENDED is not a rebind either.
  w.store.mutate('programLaneRebind', { ticketId: w.ticketId, expectedCtmSessionId: A, ctmSessionId: B, updatedAt: AT });
  w.store.mutate('programLaneUpdate', {
    ticketId: w.ticketId, endedJson: JSON.stringify({ at: AT, by: 'tl', outcome: 'dropped' }), updatedAt: AT,
  });
  assert.equal(laneReboundFor(w.db, w.memberOf(A)), null, 'an ended lane has no live holder');
});

test('neither reader touches the file system', () => {
  const w = world();
  const original = {
    readFileSync: fs.readFileSync,
    readdirSync: fs.readdirSync,
    statSync: fs.statSync,
    existsSync: fs.existsSync,
  };
  const boom = (file) => { throw new Error(`no file I/O allowed in this test, got ${file}`); };
  fs.readFileSync = boom;
  fs.readdirSync = boom;
  fs.statSync = boom;
  fs.existsSync = boom;
  try {
    assert.equal(laneOrphans(w.db, w.lane(), sessions(LIVE)).length, 2);
    assert.deepEqual(laneReboundFor(w.db, w.memberOf(A)), {
      ticket_id: w.ticketId, slug: 'lane-one', bound_ctm_session_id: B,
    });
    // The refusal path runs here too: it reads the same two tables and nothing else.
    assert.equal(laneReboundFor(w.db, w.memberOf(B)), null);
  } finally {
    fs.readFileSync = original.readFileSync;
    fs.readdirSync = original.readdirSync;
    fs.statSync = original.statSync;
    fs.existsSync = original.existsSync;
  }
});

test('a bare caller (no db, no deps) answers [] / null and never throws', () => {
  assert.deepEqual(laneOrphans(null, null, {}), []);
  assert.deepEqual(laneOrphans({}, { ticketId: 'lane_x' }, { laneLiveness: () => ({ state: 'live' }) }), []);
  assert.equal(laneReboundFor(null, null), null);
  assert.equal(laneReboundFor({}, { role: 'tl', ticketId: null, ctmSessionId: A, programId: 'p' }), null);
});
