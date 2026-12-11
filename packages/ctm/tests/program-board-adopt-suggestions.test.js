'use strict';

// @test-inputs: ../lib/program/board.js ../lib/program/lane-orphans.js ../lib/program/lane-liveness.js ../lib/program/store-read.js ../lib/storage/program-store.js

// (program board stale adopt suggestions): the board's ADOPT suggestion is the `lane_duplicate`
// alert built by lib/program/board.js#laneDuplicateAlerts from lib/program/lane-orphans.js#laneOrphans
// (`next: memda_program_adopt { ... }`).
//
// A suggestion must NOT be produced for:
//   (a) an ended / closed / stale session (no live process, ended status);
//   (b) a session that is already a member / lane of this or another program (holds a lane ticket,
//       is a lane session, or is the EM itself);
//   (c) a row whose lane cannot be resolved.
//
// Only a valid LIVE NON-MEMBER session is suggested. Tier: unit — in-memory better-sqlite3 handle,
// injected readers, no port, no child process, no process.env write. Invented ids only.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { getLane, getMember } = require('../lib/program/store-read');
const { laneOrphans } = require('../lib/program/lane-orphans');
const { laneLiveness } = require('../lib/program/lane-liveness');
const { buildBoard } = require('../lib/program/board');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const AT = '2026-11-23T09:00:00.000Z';
const EM = 'sess-em';
const BOUND = 'sess-bound';   // the lane's own bound session — never its own orphan
const VALID = 'sess-valid';   // the one session that SHOULD be suggested (live, non-member)
const STALE = 'sess-stale';   // (a) an ended/closed session
const LANE = 'sess-lane';     // (b) already a lane session (in ANOTHER program)
const GHOST = 'sess-ghost';   // (c) a session whose lane cannot be resolved

/**
 * One program with a single un-ended local lane `ticketId` bound to a fresh session, plus four
 * sessions that reported on it. Their membership/ledger shapes vary so each exclusion can be
 * exercised in isolation.
 */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);

  const programId = store.mutate('programCreate', {
    slug: 'prog-c3', title: 'Program C3', emCtmSessionId: EM, charterJson: '{}', createdAt: AT,
  }).id;
  const otherProgramId = store.mutate('programCreate', {
    slug: 'prog-other', title: 'Program Other', emCtmSessionId: 'sess-em-2', charterJson: '{}', createdAt: AT,
  }).id;

  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-c3', title: 'Lane C3', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: null, createdAt: AT,
  }).ticket_id;
  const bound = BOUND;
  store.mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId: bound, updatedAt: AT });
  store.mutate('programMemberUpsert', { ctmSessionId: bound, programId, role: 'tl', ticketId, joinedAt: AT });

  // Every candidate reported on the lane's ticket at some point.
  for (const [id, summary] of [[VALID, 'valid'], [STALE, 'stale'], [LANE, 'lane'], [GHOST, 'ghost']]) {
    store.mutate('programReportAppend', {
      ticketId, ctmSessionId: id, state: 'progress', summary, at: AT,
    });
  }

  // VALID: a plain ticketless TL of THIS program — the only session that should be suggested.
  store.mutate('programMemberUpsert', { ctmSessionId: VALID, programId, role: 'tl', ticketId: null, joinedAt: AT });
  // STALE: also a ticketless TL of this program, but its session has ended (the ledger says so).
  store.mutate('programMemberUpsert', { ctmSessionId: STALE, programId, role: 'tl', ticketId: null, joinedAt: AT });
  // LANE: it is already the TL of a lane of ANOTHER program — never this program's adopt candidate.
  const otherTicket = store.mutate('programLaneCreate', {
    programId: otherProgramId, slug: 'lane-other', title: 'Lane Other', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: LANE, createdAt: AT,
  }).ticket_id;
  store.mutate('programMemberUpsert', { ctmSessionId: LANE, programId: otherProgramId, role: 'tl', ticketId: otherTicket, joinedAt: AT });
  // GHOST: a ticketless TL of this program that is the program's EM — the EM is never adopted.
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });

  return { db, store, programId, otherProgramId, ticketId, lane: () => getLane(db, ticketId) };
}

/** A laneLiveness reader over a plain id -> runtime-record map (an id outside it is 'absent'). */
function livenessOf(map) {
  return { laneLiveness: (id) => laneLiveness(map[String(id)]) };
}

const LIVE_MAP = {
  [BOUND]: { ptyProcess: {} },
  [VALID]: { ptyProcess: {} },
  [STALE]: { ptyProcess: {} },
  [EM]: { ptyProcess: {} },
};

test('laneOrphans: only the valid live non-member session is an orphan of the lane', () => {
  const w = world();
  const deps = {
    ...livenessOf(LIVE_MAP),
    // The ledger says the STALE session has ended; every other candidate is still up.
    sessionStatusFor: (id) => (String(id) === STALE ? 'closed' : 'idle'),
  };
  const orphans = laneOrphans(w.db, w.lane(), deps);
  assert.deepEqual(
    orphans.map((o) => o.ctm_session_id), [VALID],
    'ended session, a lane of another program and the EM are all excluded — only the valid one remains',
  );
  assert.equal(orphans[0].liveness, 'live');
});

test('board: the adopt suggestion names ONLY the valid session', () => {
  const w = world();
  const deps = {
    ...livenessOf(LIVE_MAP),
    sessionStatusFor: (id) => (String(id) === STALE ? 'closed' : 'idle'),
  };
  const board = buildBoard(w.db, w.programId, deps);
  assert.equal(board.alerts.length, 1, 'exactly one lane_duplicate suggestion');
  assert.equal(board.alerts[0].kind, 'lane_duplicate');
  assert.match(board.alerts[0].next, /memda_program_adopt/);
  assert.deepEqual(board.alerts[0].orphans.map((o) => o.ctm_session_id), [VALID]);
});

test('an ended lane, a stale-only set and an unresolvable lane each produce NO suggestion', () => {
  const w = world();
  // A ledger that calls everything ended: no live session remains -> no suggestion.
  assert.deepEqual(
    laneOrphans(w.db, w.lane(), { ...livenessOf(LIVE_MAP), sessionStatusFor: () => 'exited' }), [],
    'a stale/ended session is not a suggestion',
  );
  // A session absent from the runtime map is not a suggestion.
  assert.deepEqual(
    laneOrphans(w.db, w.lane(), { ...livenessOf({ [VALID]: { ptyProcess: {} } }), sessionStatusFor: () => 'closed' }), [],
    'no live process of the valid session -> nothing to suggest',
  );
  // A lane that cannot be resolved (no ticket) yields nothing.
  assert.deepEqual(laneOrphans(w.db, { ...w.lane(), ticketId: '' }, livenessOf(LIVE_MAP)), [],
    'an unresolvable lane yields no suggestion');
  // A program with no such lane at all yields nothing.
  assert.deepEqual(laneOrphans(w.db, { programId: w.programId, ticketId: 'lane_missing' }, livenessOf(LIVE_MAP)), [],
    'a lane that never existed yields no suggestion');
});

test('bound elsewhere: a session already bound as another lane of THIS program is not suggested', () => {
  const w = world();
  // Create a second lane of the same program, bind LANE's session to it, and leave that session
  // reporting on the lane under test with a TICKETLESS member row (the inconsistent shape an old
  // re-seat, or a rebind whose member write died, can leave). It is already a lane — the board must
  // not suggest adopting it.
  const otherTicket = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-bound-elsewhere', title: 'Lane Bound Elsewhere',
    laneClass: 'implementation', whySession: 'multi_wp', ctmSessionId: null, createdAt: AT,
  }).ticket_id;
  w.store.mutate('programLaneRebind', { ticketId: otherTicket, expectedCtmSessionId: null, ctmSessionId: LANE, updatedAt: AT });
  w.store.mutate('programMemberUpsert', { ctmSessionId: LANE, programId: w.programId, role: 'tl', ticketId: null, joinedAt: AT });
  w.store.mutate('programReportAppend', { ticketId: w.ticketId, ctmSessionId: LANE, state: 'progress', summary: 'lane here', at: AT });

  const deps = {
    ...livenessOf({ ...LIVE_MAP, [LANE]: { ptyProcess: {} } }),
    sessionStatusFor: (id) => (String(id) === STALE ? 'closed' : 'idle'),
  };
  const ids = laneOrphans(w.db, w.lane(), deps).map((o) => o.ctm_session_id);
  assert.equal(ids.includes(LANE), false, 'a session already bound as another lane is never suggested');
  assert.deepEqual(ids, [VALID], 'only the valid non-member session remains');
});

test("a session bound to ANOTHER program's lane is not suggested either", () => {
  const w = world();
  // world() bound LANE to prog-other's lane. Give it the stale member shape (a TICKETLESS TL of THIS
  // program) and a report on this program's lane: it is still a lane session somewhere, so it must not
  // be offered as this program's adopt candidate.
  w.store.mutate('programMemberUpsert', { ctmSessionId: LANE, programId: w.programId, role: 'tl', ticketId: null, joinedAt: AT });
  w.store.mutate('programReportAppend', { ticketId: w.ticketId, ctmSessionId: LANE, state: 'progress', summary: 'stale', at: AT });

  const deps = {
    ...livenessOf({ ...LIVE_MAP, [LANE]: { ptyProcess: {} } }),
    sessionStatusFor: (id) => (String(id) === STALE ? 'closed' : 'idle'),
  };
  const ids = laneOrphans(w.db, w.lane(), deps).map((o) => o.ctm_session_id);
  assert.deepEqual(ids, [VALID], "a session bound to another program's lane is excluded");
});

test('unresolvable identity: a lane whose identity cannot be resolved produces NO suggestion', () => {
  const w = world();
  const deps = {
    ...livenessOf(LIVE_MAP),
    sessionStatusFor: (id) => (String(id) === STALE ? 'closed' : 'idle'),
  };
  // A hand-edited / legacy lane row with no slug has no label to print: the suggestion would read
  // "lane: unknown", so the builder emits nothing for it.
  w.db.prepare('UPDATE program_lanes SET slug = \'\' WHERE ticket_id = ?').run(w.ticketId);
  assert.deepEqual(buildBoard(w.db, w.programId, deps).alerts, [], 'an unresolvable lane yields no suggestion');
  // Control: restore a real slug and the very same world DOES suggest — the guard is the identity, not
  // the fixture.
  w.db.prepare('UPDATE program_lanes SET slug = ? WHERE ticket_id = ?').run('lane-c3', w.ticketId);
  const board = buildBoard(w.db, w.programId, deps);
  assert.equal(board.alerts.length, 1);
  assert.equal(board.alerts[0].slug, 'lane-c3');
  assert.deepEqual(board.alerts[0].orphans.map((o) => o.ctm_session_id), [VALID]);
});
