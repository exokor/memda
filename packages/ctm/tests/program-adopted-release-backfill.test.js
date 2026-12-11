'use strict';

// @test-inputs: ../lib/program/watchdog.js ../lib/program/lane-close.js ../lib/program/lane-model.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js

// The
// one-time release of the ADOPTED ended lanes already on disk, and the tool text that says so.
//
// The regression this file exists for: an adopted lane is a session that was
// already running when it joined the program. The fix releases such a lane the moment its EM
// ends it, but a lane ended BEFORE that rule existed carries no `release` in its `ended_json`,
// so `laneOwnsSession` still answers "owns" and the follow-through can close the same
// conversation again and again.
//
//   Ended + local + adopted + unreleased rows get `release.cause='backfill_adopted'`; a second
//          run releases 0; remote rows, spawned rows, already-released rows and un-ended rows are
//          untouched; a session whose `program_members` row belongs to ANOTHER program keeps it.
//          A read/write failure is REPORTED and the pass continues; a failed table read releases 0.
//   The pass runs ONCE per store (the watchdog tick drives it twice), logs its one line, and runs
//          BEFORE the orphan closes — an adopted ended lane in a recently ended program is never offered
//          to the closer, while a spawned ended lane in the same program still is.
//
// Tier: unit. The in-memory/temp program store and its schema are the REAL ones
// (lib/storage/program-store.js), and the tick is driven through the REAL `createWatchdog#tickOnce`
// with a fake clock, a fake liveness reader and a recording/runtime closer pair. No port, no child
// process, no `require('../db')`, no `process.env` write.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createWatchdog, backfillAdoptedRelease } = require('../lib/program/watchdog');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-18T00:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function iso(ms) {
  return new Date(ms).toISOString();
}

// --- fixtures -------------------------------------------------------------------------------------

/** The in-memory handle plus the REAL program store: one `db` holds several programs. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  return { db, store, mutate: (op, args) => store.mutate(op, args) };
}

function addProgram(w, slug, emCtmSessionId = EM) {
  return w.mutate('programCreate', {
    slug, title: slug, emCtmSessionId,
    charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(T0),
  }).id;
}

/** End a program the way `program-ops.js#_endProgramCore` does. */
function endProgram(w, programId, at) {
  w.mutate('programUpdate', {
    id: programId,
    state: 'ended',
    endedAt: iso(at),
    endedJson: JSON.stringify({ at: iso(at), by: 'em', outcome: 'completed', reason: 'all_lanes_done' }),
    updatedAt: iso(at),
    fromStates: ['active'],
  });
}

/**
 * One lane written with the REAL store. `adopted` stamps `model_choice.source === 'adopted'` — the
 * mark `isAdoptedLane` reads — and `ended`/`endedAt` write the `ended_json` the end doors write.
 * @param {object} w the world
 * @param {string} programId the lane's program
 * @param {{slug:string, ctmSessionId:string, adopted?:boolean, machineId?:string, endedAt?:number|null,
 *   ended?:object|null, member?:boolean, memberProgramId?:string}} lane
 * @returns {string} the ticket id
 */
function addLane(w, programId, {
  slug, ctmSessionId, adopted = false, machineId, endedAt = null, ended = null,
  member = true, memberProgramId = programId,
} = {}) {
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId,
    machineId: machineId === undefined ? undefined : machineId,
    modelChoice: { source: adopted ? 'adopted' : 'recommended', model: 'claude-opus-4' },
    createdAt: iso(T0 - 3 * DAY),
  }).ticket_id;
  if (member) {
    w.mutate('programMemberUpsert', {
      ctmSessionId, programId: memberProgramId, role: 'tl', ticketId, joinedAt: iso(T0 - 3 * DAY),
    });
  }
  if (ended !== null || endedAt !== null) {
    w.mutate('programLaneUpdate', {
      ticketId,
      endedJson: JSON.stringify(ended || { at: iso(endedAt), by: 'em', outcome: 'delivered' }),
      updatedAt: iso(endedAt === null ? T0 : endedAt),
    });
  }
  return ticketId;
}

/** The row's `ended_json`, parsed. */
function endedOf(w, ticketId) {
  const row = w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId);
  return row && row.ended_json === null ? null : JSON.parse(row.ended_json);
}

/** The store's mutation door, wrapped to record the ops it is asked for (order preserved). */
function recordingStore(w, events = []) {
  return (op, args) => {
    events.push({ op, ticketId: args && args.ticketId, ctmSessionId: args && args.ctmSessionId });
    return w.store.mutate(op, args);
  };
}

// --- The pass itself --------------------------------------------------------------------

test('an ended local adopted unreleased lane gains the backfill release, once', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-adopted');
  const otherProgram = addProgram(w, 'prog-other');
  const adopted = addLane(w, programId, { slug: 'lane-adopted', ctmSessionId: 'sess-adopted', adopted: true, endedAt: T0 - 2 * HOUR });
  const spawned = addLane(w, programId, { slug: 'lane-spawned', ctmSessionId: 'sess-spawned', endedAt: T0 - 2 * HOUR });
  const remote = addLane(w, programId, { slug: 'lane-remote', ctmSessionId: 'sess-remote', adopted: true, machineId: 'box-b', endedAt: T0 - 2 * HOUR });
  const released = addLane(w, programId, {
    slug: 'lane-released', ctmSessionId: 'sess-released', adopted: true,
    ended: { at: iso(T0 - 3 * HOUR), by: 'em', outcome: 'delivered', release: { at: iso(T0 - 3 * HOUR), by: 'em', cause: 'adopted_end' } },
  });
  const open = addLane(w, programId, { slug: 'lane-open', ctmSessionId: 'sess-open', adopted: true });
  // Adopted and ended, but its membership row now belongs to ANOTHER program (re-adopted since).
  const reAdopted = addLane(w, programId, {
    slug: 'lane-re-adopted', ctmSessionId: 'sess-re-adopted', adopted: true,
    endedAt: T0 - 4 * HOUR, memberProgramId: otherProgram,
  });
  assert.ok(otherProgram, 'the other program exists');

  const store = recordingStore(w);
  const first = await backfillAdoptedRelease({ handle: () => w.db, store, at: T0 });
  assert.equal(first.released, 2, 'exactly the two adopted+local+ended+unreleased rows are released');

  const release = endedOf(w, adopted).release;
  assert.deepEqual(release, { at: iso(T0), by: 'ctm', cause: 'backfill_adopted' },
    'the release rides the ended record: {at, by:"ctm", cause:"backfill_adopted"}');

  assert.equal(endedOf(w, spawned).release, undefined, 'a SPAWNED ended lane is untouched');
  assert.equal(endedOf(w, remote).release, undefined, 'a REMOTE lane is not released from here');
  assert.deepEqual(endedOf(w, released).release, { at: iso(T0 - 3 * HOUR), by: 'em', cause: 'adopted_end' },
    'an already-released row keeps its own release — the pass is idempotent, not a re-writer');
  assert.equal(w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(open).ended_json, null,
    'an UN-ENDED lane is not even selected');
  assert.equal(endedOf(w, reAdopted).release.cause, 'backfill_adopted', 'a re-adopted ended lane is still released');

  // The membership half: THIS lane's program's row goes; the re-adopted session keeps its new program.
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE ctm_session_id = ?').get('sess-adopted').n, 0,
    'the adopted session leaves the program it was adopted by');
  assert.equal(w.db.prepare('SELECT program_id FROM program_members WHERE ctm_session_id = ?').get('sess-re-adopted').program_id,
    otherProgram, 'a session since adopted into another program keeps THAT membership');

  // Idempotence: a second run finds nothing to do and rewrites nothing.
  const second = await backfillAdoptedRelease({ handle: () => w.db, store, at: T0 + HOUR });
  assert.equal(second.released, 0, 'a second run releases 0');
  assert.equal(endedOf(w, adopted).release.at, iso(T0), 'and the first run release is not rewritten');
});

test('a failing row write is REPORTED and the pass continues; a failed read releases 0', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-errors');
  const bad = addLane(w, programId, { slug: 'lane-bad', ctmSessionId: 'sess-bad', adopted: true, endedAt: T0 - 2 * HOUR });
  const good = addLane(w, programId, { slug: 'lane-good', ctmSessionId: 'sess-good', adopted: true, endedAt: T0 - 2 * HOUR });
  assert.ok(bad && good);

  // One row's write throws; the other still lands.
  const store = (op, args) => {
    if (op === 'programLaneUpdate' && args.ticketId === bad) throw new Error('disk on fire');
    return w.store.mutate(op, args);
  };
  const errors = [];
  const originalError = console.error;
  const originalInfo = console.info;
  console.error = (...args) => { errors.push(args.map((arg) => (arg && arg.message) || String(arg)).join(' ')); };
  console.info = () => {};
  let result = null;
  try {
    result = await backfillAdoptedRelease({ handle: () => w.db, store, at: T0 });
  } finally {
    console.error = originalError;
    console.info = originalInfo;
  }
  assert.equal(result.released, 1, 'the successful row is still released');
  assert.equal(endedOf(w, good).release.cause, 'backfill_adopted');
  assert.equal(endedOf(w, bad).release, undefined, 'the failed row keeps its un-released record');
  const reported = errors.filter((line) => line.startsWith('[program-watchdog] adopted release backfill'));
  assert.equal(reported.length, 1, `exactly one REPORT line for the failing row (got ${JSON.stringify(errors)})`);
  assert.match(reported[0], /disk on fire/);

  // A table that cannot be read at all releases nothing and reports once.
  const brokenDb = new Proxy(w.db, {
    get(target, prop) {
      if (prop !== 'prepare') return target[prop];
      return (sql) => {
        if (String(sql).includes('FROM program_lanes')) throw new Error('boom: lanes unreadable');
        return target.prepare(sql);
      };
    },
  });
  const lines = [];
  console.error = (...args) => { lines.push(args.map((arg) => (arg && arg.message) || String(arg)).join(' ')); };
  console.info = () => {};
  let none = null;
  try {
    none = await backfillAdoptedRelease({ handle: () => brokenDb, store: recordingStore(w), at: T0 });
  } finally {
    console.error = originalError;
    console.info = originalInfo;
  }
  assert.deepEqual(none, { released: 0 }, 'an unreadable table releases 0');
  assert.equal(lines.filter((line) => line.includes('adopted release backfill read failed:')).length, 1,
    'and reports it exactly once');
});

// --- The tick runs it once, before the orphan pass ---------------------------------------

function livenessReader(sessions) {
  return (id) => ({ state: sessions.has(String(id)) ? sessions.get(String(id)) : 'absent' });
}

function harness(w, sessions, store, events, t = T0) {
  const clock = { t };
  // ONE ordered log of everything that happened, shared by the store door and the closer, so
  // "the backfill ran before the orphan closes" is a fact about positions, not two separate lists.
  const closeLaneRuntime = async (sessionId) => {
    events.push({ op: 'closeLaneRuntime', sessionId: String(sessionId) });
    sessions.delete(String(sessionId));
    return { state: 'closed' };
  };
  const closeLaneSession = async (lane, deps, opts) => deps.closeLaneRuntime(lane.ctmSessionId, { now: opts && opts.now });
  const watchdog = createWatchdog({
    db: w.db,
    store,
    router: { onWatchdogAlert: () => [] },
    now: () => clock.t,
    closeLaneSession,
    closeLaneRuntime,
    laneLiveness: livenessReader(sessions),
    sessionStatusFor: () => null,
  });
  const bag = { watchdog, events, info: [], errors: [] };
  bag.tick = async () => {
    clock.t += MIN;
    const originalInfo = console.info;
    const originalError = console.error;
    console.info = (...args) => { bag.info.push(args.map(String).join(' ')); };
    console.error = (...args) => { bag.errors.push(args.map((arg) => (arg && arg.message) || String(arg)).join(' ')); };
    try {
      return await watchdog.tickOnce();
    } finally {
      console.info = originalInfo;
      console.error = originalError;
    }
  };
  return bag;
}

test('the tick runs the backfill once, before the orphan pass, and never closes an adopted lane', async () => {
  const w = world();
  const active = addProgram(w, 'prog-active');
  addLane(w, active, { slug: 'lane-live', ctmSessionId: 'sess-live' }); // an OPEN lane, never a target
  const endedProgram = addProgram(w, 'prog-ended');
  const adoptedTicket = addLane(w, endedProgram, {
    slug: 'lane-adopted', ctmSessionId: 'sess-adopted-ended', adopted: true, endedAt: T0 - 2 * DAY,
  });
  const spawnedTicket = addLane(w, endedProgram, {
    slug: 'lane-spawned', ctmSessionId: 'sess-spawned-ended', endedAt: T0 - 2 * DAY,
  });
  endProgram(w, endedProgram, T0 - 2 * DAY);
  assert.ok(adoptedTicket && spawnedTicket);

  const sessions = new Map([['sess-live', 'live'], ['sess-adopted-ended', 'live'], ['sess-spawned-ended', 'live']]);
  const events = [];
  const store = recordingStore(w, events);
  const h = harness(w, sessions, store, events);

  await h.tick();

  const releaseIndex = events.findIndex((entry) => entry.op === 'programLaneUpdate' && entry.ticketId === adoptedTicket);
  const closeIndex = events.findIndex((entry) => entry.op === 'closeLaneRuntime' && entry.sessionId === 'sess-spawned-ended');
  assert.ok(!events.some((entry) => entry.op === 'closeLaneRuntime' && entry.sessionId === 'sess-adopted-ended'),
    'the adopted lane is NEVER offered to the closer');
  assert.ok(releaseIndex >= 0, 'the adopted ended lane is released on the first tick');
  assert.equal((endedOf(w, adoptedTicket).release || {}).cause, 'backfill_adopted');
  assert.equal(events.filter((entry) => entry.op === 'programLaneUpdate' && entry.ticketId === adoptedTicket).length, 1,
    'released exactly once');
  assert.ok(closeIndex >= 0,
    'the spawned ended lane in the same ended program is still closed (the follow-through is unchanged)');
  assert.ok(releaseIndex < closeIndex, 'the backfill ran BEFORE the orphan pass closed anything');

  const backfillLines = h.info.filter((line) => line === '[program-watchdog] adopted release backfill: released=1');
  assert.equal(backfillLines.length, 1, `the pass logs its one line (got ${JSON.stringify(h.info)})`);

  // Second tick on the SAME store: the pass is not run again (WeakSet), and nothing new is released.
  await h.tick();
  const lines2 = h.info.filter((line) => line.startsWith('[program-watchdog] adopted release backfill:'));
  assert.equal(lines2.length, 1, 'the pass ran once across two ticks');
  assert.ok(!events.some((entry) => entry.op === 'closeLaneRuntime' && entry.sessionId === 'sess-adopted-ended'),
    'and still no adopted lane was ever closed');
  assert.equal(endedOf(w, adoptedTicket).release.at, iso(T0 + MIN),
    "the release timestamp is the FIRST tick's clock, not the second's");
});
