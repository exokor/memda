'use strict';

// @test-inputs: ../lib/program/board.js ../lib/program/stage.js ../lib/program/em-lane-work.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v68-program-watch-machine.js ../lib/db-domain-tables.js

//   * the lane row carries `idle_since` (the watchdog's own `lastActivityAt` reading, as ISO or null)
//     and `ended` (the parsed `ended_json`, or null), so an ended-but-live lane is visible on the board
//     and the 45 min the nudge waits for is readable rather than inferred from `last_report.at`;
//   * with `sessionStatusFor` answering `'idle'`, the lane's stage is the idle row — `{stage:'idle'}`.
//
// Tier: unit, and a NEW FILE on purpose: tests/program-board.test.js is at its 1500-line cap.
// In-memory better-sqlite3 handle, real program store,
// injected readers — no port, no child process, no process.env write, no require('../db').

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { buildBoard } = require('../lib/program/board');
const { recordReport } = require('../lib/program/report');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-14T10:00:00.000Z');
const MIN = 60_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

/** One program on an in-memory handle, with the `ctm_sessions` rows the board's durable half reads. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (
    id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))`);
  for (const [id, title] of [[EM, 'sa-close-idle'], ['sess-idle', 'lane-idle'], ['sess-done', 'lane-done']]) {
    db.prepare('INSERT INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, ?)').run(id, title, iso(T0));
  }
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = store.mutate('programCreate', {
    id: 'prg_board_lane_close', slug: 'close-idle', title: 'close-idle', emCtmSessionId: EM,
    charter: {}, createdAt: T0,
  }).id;
  return { db, store, programId, mutate: store.mutate };
}

function addLane(w, { slug, ctmSessionId, ended = null, machineId }) {
  const ticketId = w.mutate('programLaneCreate', {
    programId: w.programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId,
    machineId: machineId === undefined ? undefined : machineId, createdAt: iso(T0),
  }).ticket_id;
  w.mutate('programMemberUpsert', { ctmSessionId, programId: w.programId, role: 'tl', ticketId, joinedAt: iso(T0) });
  if (ended) w.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify(ended), updatedAt: iso(T0) });
  return ticketId;
}

test('a lane row carries idle_since from the watchdog reader, and stage `idle` when the ledger says idle', () => {
  const w = world();
  addLane(w, { slug: 'lane-idle', ctmSessionId: 'sess-idle' });

  const board = buildBoard(w.db, w.programId, {
    sessionStatusFor: (id) => (id === 'sess-idle' ? 'idle' : null),
    laneLiveness: () => ({ state: 'live' }),
    lastActivityAt: (id) => (id === 'sess-idle' ? T0 + 46 * MIN : null),
  });

  assert.equal(board.lanes.length, 1);
  const lane = board.lanes[0];
  // Row 9: the platform's verdict is what makes `idle` reachable at all.
  assert.deepEqual(lane.stage, { stage: 'idle' });
  assert.equal(lane.idle_since, iso(T0 + 46 * MIN));
  assert.equal(lane.ended, null, 'a lane that has not ended carries null, not undefined');
});

test('an ended lane carries its parsed ended record, so the board can show an ended-but-live lane', () => {
  const w = world();
  const ended = { at: iso(T0), by: 'em', outcome: 'delivered', reason: 'shipped' };
  const ticketId = addLane(w, { slug: 'lane-done', ctmSessionId: 'sess-done', ended });

  const board = buildBoard(w.db, w.programId, {
    sessionStatusFor: () => 'idle',
    laneLiveness: () => ({ state: 'live' }),
    lastActivityAt: () => T0,
  });

  const lane = board.lanes[0];
  assert.equal(lane.ticket_id, ticketId);
  assert.deepEqual(lane.ended, ended);
  // Row 1 still wins for an ended lane: the end is the fact, the idle stamp beside it is context.
  assert.deepEqual(lane.stage, { stage: 'ended' });
  assert.equal(lane.idle_since, iso(T0));
});

test('no activity reader (or a refusing one) leaves idle_since null rather than guessing', () => {
  const w = world();
  addLane(w, { slug: 'lane-idle', ctmSessionId: 'sess-idle' });

  // No reader wired at all: today's board, plus the two new keys.
  const without = buildBoard(w.db, w.programId, { sessionStatusFor: () => 'running' });
  assert.equal(without.lanes[0].idle_since, null);
  assert.equal(without.lanes[0].ended, null);
  assert.deepEqual(without.lanes[0].stage, { stage: 'working' });

  // A reader that throws is "no reading" — never a failed board.
  const refusing = buildBoard(w.db, w.programId, {
    lastActivityAt: () => { throw new Error('session map torn down'); },
  });
  assert.equal(refusing.lanes[0].idle_since, null);
});

test('an ended lane keeps the machine badge rule untouched (idle_since never overrides the stage)', () => {
  const w = world();
  addLane(w, { slug: 'lane-local', ctmSessionId: 'sess-idle', ended: { at: iso(T0), by: 'em', outcome: 'handed_in' } });

  const board = buildBoard(w.db, w.programId, {
    sessionStatusFor: () => 'idle',
    lastActivityAt: () => T0,
  });

  assert.deepEqual(board.lanes[0].stage, { stage: 'ended' });
  assert.equal(board.lanes[0].liveness, null, 'no liveness reader still reads null');
});

test('a report from the lane is still rendered exactly as before beside the new keys', () => {
  const w = world();
  const ticketId = addLane(w, { slug: 'lane-idle', ctmSessionId: 'sess-idle' });
  recordReport(
    { ctmSessionId: 'sess-idle', state: 'progress', summary: 'still going' },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0) },
  );

  const board = buildBoard(w.db, w.programId, {
    sessionStatusFor: () => 'idle',
    lastActivityAt: () => T0 + MIN,
  });

  const lane = board.lanes[0];
  assert.equal(lane.ticket_id, ticketId);
  assert.deepEqual(lane.last_report, { state: 'progress', summary: 'still going', at: iso(T0) });
  assert.equal(lane.stage.stage, 'idle');
  assert.equal(lane.idle_since, iso(T0 + MIN));
});
