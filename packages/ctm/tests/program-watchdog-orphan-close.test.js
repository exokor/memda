'use strict';

// @test-inputs: ../lib/program/watchdog.js ../lib/program/watchdog-lane-steps.js ../lib/program/lane-close.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js

// The orphan-close follow-through —
// the two orphan populations the close follow-through never walked, and the four facts that bound it.
//
// The regressions this file exists for:
//
//   The follow-through ran inside `activeProgramIds()`'s loop (`state='active'` only). A program
//        ends only once EVERY lane has ended, so the close a lane's `lane_end` DEFERRED (the lane was
//        mid-turn — the common case) is orphaned at the instant of the program's end.
//        Six such sessions were observed, 2-3 days after their programs ended.
//   A `program_members` row with `role='tl'` and no lane at all (the lane-duplicate era's
//        leftover) is still grouped by the sidebar and no step ever looked at it. One was observed.
//
//   An ended program (2 days old) with an ended lane whose session is still up → closed on the
//          next tick; one ended 8 days ago (outside the 7-day window) → untouched.
//   A `tl` member with `ticket_id=''` joined 1 h ago → closed (its `joined_at` is the synthetic
//          lane's `ended.at`, so `closeStep`'s grace measures it); joined 5 min ago → untouched.
//   A member whose session IS some lane's `ctm_session_id`, an EM (`role='em'`), and a member
//          whose ticket names an OPEN lane are each never passed to the closer.
//   A synthetic close writes no `program_lanes` row and logs its `lane close member:…` line.
//   A reader that throws → ONE REPORT line, and the rest of the tick still runs.
//   The meta-test: 30 ticks over 3 ended-lane + 6 ended-program + 1 unbound orphan sessions
//          (deferred and live mixed) with 10 open lanes and 3 EMs → exactly the 10 orphans are closed,
//          ≤ LANE_CLOSE_MAX_PER_TICK live closes per tick, and no open-lane or EM session is ever
//          passed to the closer.
//
// Tier: unit. The watchdog is driven through its REAL tick (`createWatchdog#tickOnce`) over an
// in-memory better-sqlite3 handle and the REAL program store — the schema and every `ended_json` are
// what production writes — with a fake clock, a fake liveness reader, a recording/runtime closer pair
// and a fake alert sink. No port, no child process, no `require('../db')`, no `parkSession`, and no
// process.env write.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const {
  createWatchdog, ENDED_PROGRAM_CLOSE_WINDOW_MS, recentlyEndedProgramIds, unboundTlMembers,
} = require('../lib/program/watchdog');
const { LANE_CLOSE_GRACE_MS, LANE_CLOSE_MAX_PER_TICK } = require('../lib/program/lane-close');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-17T00:00:00.000Z');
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

/** One ACTIVE program — `activeProgramIds()` (the tick's own reader) finds them all. */
function addProgram(w, slug, emCtmSessionId = EM) {
  return w.mutate('programCreate', {
    slug, title: slug, emCtmSessionId,
    charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(T0),
  }).id;
}

/**
 * One lane written with the REAL store, so the watchdog reads exactly what production writes: the row
 * through `programLaneCreate`, its membership through `programMemberUpsert`, and — when `endedAt` is
 * given — the `ended_json` `program-ops.js#laneEnd` writes (`programLaneUpdate {endedJson}`).
 * @param {object} w the world
 * @param {string} programId
 * @param {{slug:string, ctmSessionId:string, endedAt?:number, machineId?:string, memberRole?:string,
 *   memberTicketId?:string|null}} lane
 * @returns {string} the ticket id
 */
function addLane(w, programId, { slug, ctmSessionId, endedAt = null, machineId, memberRole = 'tl', memberTicketId } = {}) {
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId,
    machineId: machineId === undefined ? undefined : machineId,
    createdAt: iso(T0 - 3 * DAY),
  }).ticket_id;
  w.mutate('programMemberUpsert', {
    ctmSessionId, programId, role: memberRole,
    ticketId: memberTicketId === undefined ? ticketId : memberTicketId,
    joinedAt: iso(T0 - 3 * DAY),
  });
  if (endedAt !== null) {
    w.mutate('programLaneUpdate', {
      ticketId,
      endedJson: JSON.stringify({ at: iso(endedAt), by: 'em', outcome: 'delivered', close: { state: 'deferred', at: iso(endedAt), blockers: ['running'] } }),
      updatedAt: iso(endedAt),
    });
  }
  return ticketId;
}

/** A membership row with no lane of its own: `ticket_id=''` unless it is named. */
function addMember(w, programId, { ctmSessionId, role = 'tl', ticketId = '', joinedAt }) {
  w.mutate('programMemberUpsert', { ctmSessionId, programId, role, ticketId, joinedAt: iso(joinedAt) });
}

/** End a program the way `program-ops.js#_endProgramCore` does: ONE `programUpdate` flip + the record. */
function endProgram(w, programId, at) {
  const ended = { at: iso(at), by: 'em', outcome: 'completed', reason: 'all_lanes_done' };
  w.mutate('programUpdate', {
    id: programId, state: 'ended', endedAt: iso(at), endedJson: JSON.stringify(ended),
    updatedAt: iso(at), fromStates: ['active'],
  });
  return ended;
}

/** The session map's liveness reader: `'live'`/`'deferred'`/`'absent'`, exactly as lane-liveness reads it. */
function livenessReader(sessions) {
  return (id) => ({ state: sessions.has(String(id)) ? sessions.get(String(id)) : 'absent' });
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  clock.advance = (ms) => { clock.t += ms; return clock.t; };
  return clock;
}

/**
 * A watchdog over the given parts with everything this file needs wired: the recording closer pair, the
 * fake liveness reader and `sessionStatusFor` (no LEDGER verdict — nothing here is about a stage).
 * The close pair mirrors production's TWO layers: `closeLaneSession` is the primitive (records the
 * attempt, then delegates) and `closeLaneRuntime` is the owner close (records the session id and
 * REMOVES the session, so a later tick reads it `absent` exactly as the real close would leave it).
 * @param {{db:object, store:Function, sessions:Map, clock:object, calls:Array, tick:()=>number}} parts
 */
function makeWatchdog(parts) {
  const alerts = [];
  const closeLaneRuntime = async (sessionId) => {
    const id = String(sessionId);
    parts.runtimeCalls.push(id);
    parts.sessions.delete(id);
    return { state: 'closed' };
  };
  const closeLaneSession = async (lane, deps, opts) => {
    parts.calls.push({
      tick: parts.tick(),
      ticketId: lane.ticketId,
      sessionId: lane.ctmSessionId,
      synthetic: lane.synthetic === true,
      liveness: parts.sessions.has(String(lane.ctmSessionId)) ? parts.sessions.get(String(lane.ctmSessionId)) : 'absent',
      mode: opts && opts.mode,
    });
    return deps.closeLaneRuntime(lane.ctmSessionId, { now: opts && opts.now });
  };
  const watchdog = createWatchdog({
    db: parts.db,
    store: parts.store,
    router: { onWatchdogAlert: ({ programId, alert }) => { alerts.push({ programId, alert }); return [alerts.length]; } },
    now: parts.clock.now,
    closeLaneSession,
    closeLaneRuntime,
    laneLiveness: livenessReader(parts.sessions),
    sessionStatusFor: () => null,
  });
  return { watchdog, alerts };
}

/**
 * The four parts above in one bag, with the tick counter the closer stamps each call with. Every tick
 * runs with `console.info` (the one line per close attempt) and `console.error` (one line per REPORT)
 * captured into the bag — the runner's own output stays clean, and a test reads the lines it asserts
 * on from `info` / `errors` instead of re-patching the console.
 */
function harness(w, sessions, t = T0) {
  const clock = fakeClock(t);
  let tick = 0;
  const parts = { db: w.db, store: (op, args) => w.store.mutate(op, args), sessions, clock, calls: [], runtimeCalls: [], tick: () => tick };
  const { watchdog, alerts } = makeWatchdog(parts);
  const bag = { ...parts, watchdog, alerts, info: [], errors: [] };
  bag.tickOnce = async () => {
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
  bag.nextTick = async () => { tick += 1; clock.advance(MIN); return bag.tickOnce(); };
  return bag;
}

// --- The ended programs ---------------------------------------------------------------

test('an ended program two days old closes its ended lane; one ended eight days ago is untouched', async () => {
  const w = world();
  const live = addProgram(w, 'prog-live');
  const recent = addProgram(w, 'prog-ended-recent');
  const stale = addProgram(w, 'prog-ended-stale');

  // The two ended programs: their lanes ended before the program did (a program ends only once
  // every lane has), so the end instant is the orphan instant.
  addLane(w, recent, { slug: 'lane-recent', ctmSessionId: 'sess-recent', endedAt: T0 - 2 * DAY - HOUR });
  addLane(w, stale, { slug: 'lane-stale', ctmSessionId: 'sess-stale', endedAt: T0 - 8 * DAY - HOUR });
  endProgram(w, recent, T0 - 2 * DAY);
  endProgram(w, stale, T0 - 8 * DAY);
  assert.ok(live, 'the active program is the control');

  const sessions = new Map([['sess-recent', 'deferred'], ['sess-stale', 'deferred']]);
  const h = harness(w, sessions);

  await h.nextTick();

  assert.deepEqual(h.runtimeCalls, ['sess-recent'],
    'the RECENTLY ended program\'s lane session is closed; the 8-day-old one is outside the window');

  // The reader itself, so the window is pinned and not inferred from the tick.
  assert.equal(ENDED_PROGRAM_CLOSE_WINDOW_MS, 7 * DAY, 'the window is seven days');
  assert.deepEqual(recentlyEndedProgramIds(w.db, T0), [recent],
    'only the program ended inside the window is returned (the active one is not `state=\'ended\'`)');
  assert.deepEqual(recentlyEndedProgramIds(w.db, T0 + 4 * DAY), [recent],
    'a 2-day-old end is still inside the window four days later');
  assert.deepEqual(recentlyEndedProgramIds(w.db, T0 + 5 * DAY + 1), [],
    'and falls out of it exactly 7 days after the end');
});

// --- The unbound members and their grace ----------------------------------------------

test('a tl member with no lane closes after LANE_CLOSE_GRACE_MS and never before', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-unbound');
  addMember(w, programId, { ctmSessionId: 'sess-old', ticketId: '', joinedAt: T0 - HOUR });
  addMember(w, programId, { ctmSessionId: 'sess-new', ticketId: '', joinedAt: T0 - 5 * MIN });

  const sessions = new Map([['sess-old', 'live'], ['sess-new', 'live']]);
  const h = harness(w, sessions);

  await h.nextTick();

  assert.deepEqual(h.runtimeCalls, ['sess-old'],
    `joined ${HOUR / MIN} min ago is past the ${LANE_CLOSE_GRACE_MS / MIN} min grace; joined 5 min ago is not`);

  // The reader's own shape, verbatim, oldest membership first.
  assert.deepEqual(unboundTlMembers(w.db, programId).map((lane) => [lane.ticketId, lane.slug, lane.ctmSessionId, lane.machineId, lane.synthetic, lane.ended.by, lane.ended.reason]), [
    ['member:sess-old', 'member', 'sess-old', '', true, 'ctm', 'unbound_member'],
    ['member:sess-new', 'member', 'sess-new', '', true, 'ctm', 'unbound_member'],
  ], 'ordered by joined_at, with the synthetic shape');
  assert.equal(unboundTlMembers(w.db, programId)[0].ended.at, iso(T0 - HOUR),
    'the synthetic lane\'s ended.at is the membership\'s joined_at — that is what the grace measures');
});

test('a member that holds no process (parked/deferred) closes at once, like a real placeholder lane', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-unbound-ph');
  addMember(w, programId, { ctmSessionId: 'sess-ph', ticketId: '', joinedAt: T0 - 5 * MIN });

  const sessions = new Map([['sess-ph', 'deferred']]);
  const h = harness(w, sessions);

  await h.nextTick();

  assert.deepEqual(h.runtimeCalls, ['sess-ph'], 'a placeholder is never behind the grace');
});

// --- Who is never a candidate ---------------------------------------------------------------

test('a lane-bound session, an EM and a member whose ticket names an OPEN lane are never candidates', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-exclusions');
  const openTicket = addLane(w, programId, { slug: 'lane-open', ctmSessionId: 'sess-open' });
  const endedTicket = addLane(w, programId, { slug: 'lane-ended', ctmSessionId: 'sess-lane', endedAt: T0 - 2 * HOUR });
  // The EM membership (three rows): `role='em'`, no lane, and NOTHING may close it.
  addMember(w, programId, { ctmSessionId: 'sess-em-1', role: 'em', ticketId: '', joinedAt: T0 - 3 * HOUR });
  // A `tl` row whose ticket names the OPEN lane — the ordinary "this member IS that lane's TL" case.
  addMember(w, programId, { ctmSessionId: 'sess-open-tl', ticketId: openTicket, joinedAt: T0 - 3 * HOUR });
  // A `tl` row with no ticket whose SESSION is another lane's session (a rebind leftover).
  addMember(w, programId, { ctmSessionId: 'sess-lane', ticketId: '', joinedAt: T0 - 3 * HOUR });
  assert.ok(endedTicket, 'the ended lane exists');

  assert.deepEqual(unboundTlMembers(w.db, programId), [],
    'none of the four is an unbound member: two are excluded by their session, one by role, one by its ticket');

  const sessions = new Map([
    ['sess-open', 'live'], ['sess-lane', 'live'], ['sess-em-1', 'live'], ['sess-open-tl', 'live'],
  ]);
  const h = harness(w, sessions);
  await h.nextTick();

  assert.deepEqual(h.runtimeCalls, ['sess-lane'],
    'the ENDED lane of the active program closes (unchanged); the OPEN lane and the EM never do');
});

// --- The synthetic close ---------------------------------------------------------------------

test('a synthetic close logs `lane close member:…` and writes no program_lanes row', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-synthetic');
  addMember(w, programId, { ctmSessionId: 'sess-synth', ticketId: '', joinedAt: T0 - HOUR });
  const sessions = new Map([['sess-synth', 'live']]);

  const ops = [];
  const clock = fakeClock(T0);
  const parts = {
    db: w.db, store: (op, args) => { ops.push({ op, ticketId: args && args.ticketId }); return w.store.mutate(op, args); },
    sessions, clock, calls: [], runtimeCalls: [], tick: () => 0,
  };
  const { watchdog } = makeWatchdog(parts);
  const lines = [];
  const originalInfo = console.info;
  console.info = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    await watchdog.tickOnce();
  } finally {
    console.info = originalInfo;
  }

  assert.ok(lines.some((line) => line === '[program-watchdog] lane close member:sess-synth: closed'),
    `the attempt is logged under its synthetic ticket (got ${JSON.stringify(lines)})`);
  assert.deepEqual(ops.filter((entry) => entry.op === 'programLaneUpdate'), [],
    'no verdict write-back — there is no `program_lanes` row for a `member:` ticket to carry it');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, 'and none was created');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE ctm_session_id = ?').get('sess-synth').n, 1,
    'the membership row is left alone — closing a session is not leaving the program');
});

// --- A reader that throws --------------------------------------------------------------------

test('a throwing reader reports ONE line and the rest of the tick still runs', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-boom');
  addMember(w, programId, { ctmSessionId: 'sess-boom-member', ticketId: '', joinedAt: T0 - HOUR });
  const recent = addProgram(w, 'prog-boom-ended');
  addLane(w, recent, { slug: 'lane-boom', ctmSessionId: 'sess-boom-lane', endedAt: T0 - 2 * DAY });
  endProgram(w, recent, T0 - 2 * DAY);

  // The ended-program read is the ONE that throws — the active program's pass runs first and must be
  // unaffected.
  const db = new Proxy(w.db, {
    get(target, prop) {
      if (prop !== 'prepare') return target[prop];
      return (sql) => {
        if (String(sql).includes('json_extract(ended_json')) throw new Error('boom: programs unreadable');
        return target.prepare(sql);
      };
    },
  });

  const sessions = new Map([['sess-boom-member', 'live'], ['sess-boom-lane', 'deferred']]);
  const clock = fakeClock(T0);
  const parts = { db, store: (op, args) => w.store.mutate(op, args), sessions, clock, calls: [], runtimeCalls: [], tick: () => 1 };
  const { watchdog } = makeWatchdog(parts);
  const lines = [];
  const originalError = console.error;
  const originalInfo = console.info;
  console.error = (...args) => { lines.push(args.map((arg) => (arg && arg.message) || String(arg)).join(' ')); };
  console.info = () => {};
  let result = null;
  try {
    result = await watchdog.tickOnce();
  } finally {
    console.error = originalError;
    console.info = originalInfo;
  }

  const reported = lines.filter((line) => line.includes('ended program read failed:'));
  assert.equal(reported.length, 1, `exactly one REPORT line (got ${JSON.stringify(lines)})`);
  assert.match(reported[0], /boom: programs unreadable/);
  assert.deepEqual(parts.runtimeCalls, ['sess-boom-member'],
    'the active program\'s unbound member was still closed — the throw did not abort the tick');
  assert.deepEqual(Object.keys(result).sort(), ['alerts', 'batches', 'lanes', 'programs'],
    'and the summary keeps its shape (no new key)');
});

// --- The 30-tick meta-test ---------------------------------------------------------------------

test('meta-test: 30 ticks close exactly the 10 orphans — never an open lane, never an EM, ≤2 live per tick', async () => {
  const w = world();
  const active = addProgram(w, 'prog-meta-active');

  // 3 ended-lane orphans of the ACTIVE program (2 live, 1 deferred).
  addLane(w, active, { slug: 'lane-el-1', ctmSessionId: 'sess-el-1', endedAt: T0 - 2 * HOUR });
  addLane(w, active, { slug: 'lane-el-2', ctmSessionId: 'sess-el-2', endedAt: T0 - 2 * HOUR });
  addLane(w, active, { slug: 'lane-el-3', ctmSessionId: 'sess-el-3', endedAt: T0 - 2 * HOUR });
  // 1 unbound member of the active program.
  addMember(w, active, { ctmSessionId: 'sess-unbound', ticketId: '', joinedAt: T0 - HOUR });
  // 10 OPEN lanes: their sessions are never a close target (ten TLs).
  const openSessions = [];
  for (let index = 1; index <= 10; index += 1) {
    const id = `sess-open-${index}`;
    addLane(w, active, { slug: `lane-open-${index}`, ctmSessionId: id });
    openSessions.push(id);
  }
  // 3 EMs of the active program: `role='em'`, no lane, must never be closed (three EM sessions).
  const emSessions = ['sess-em-1', 'sess-em-2', 'sess-em-3'];
  emSessions.forEach((id, index) => addMember(w, active, { ctmSessionId: id, role: 'em', ticketId: '', joinedAt: T0 - 3 * HOUR }));

  // 6 ended-program orphans over two programs that ended 2 and 3 days ago.
  const endedSessions = [];
  [[T0 - 2 * DAY, 'e1'], [T0 - 3 * DAY, 'e2']].forEach(([endedAt, tag], programIndex) => {
    const programId = addProgram(w, `prog-meta-${tag}`);
    for (let index = 1; index <= 3; index += 1) {
      const id = `sess-ep-${tag}-${index}`;
      addLane(w, programId, { slug: `lane-${tag}-${index}`, ctmSessionId: id, endedAt: endedAt - HOUR });
      endedSessions.push(id);
    }
    endProgram(w, programId, endedAt);
    assert.ok(programIndex === 0 || programIndex === 1, 'two ended programs');
  });

  const orphans = ['sess-el-1', 'sess-el-2', 'sess-el-3', 'sess-unbound', ...endedSessions];
  assert.equal(orphans.length, 10, '3 ended-lane + 1 unbound + 6 ended-program');
  // Deferred and live mixed, exactly as intended: every ended-program lane and two of the three
  // ended-lane sessions are LIVE, the rest hold no process.
  const sessions = new Map();
  ['sess-el-2', 'sess-el-3', ...endedSessions].forEach((id) => sessions.set(id, 'live'));
  sessions.set('sess-el-1', 'deferred');
  sessions.set('sess-unbound', 'deferred');
  openSessions.forEach((id) => sessions.set(id, 'live'));
  emSessions.forEach((id) => sessions.set(id, 'live'));

  const h = harness(w, sessions);
  for (let tick = 1; tick <= 30; tick += 1) {
    await h.nextTick();
  }

  const closed = [...new Set(h.runtimeCalls)];
  assert.deepEqual(closed.sort(), orphans.slice().sort(),
    'after 30 ticks EXACTLY the ten orphans have been closed — nothing more, nothing less');
  assert.equal(h.runtimeCalls.length, 10,
    'and each exactly once: a closed session reads `absent` on the next tick, so there is no re-close');

  const perTick = new Map();
  for (const call of h.calls) {
    assert.ok(!openSessions.includes(String(call.sessionId)), `an OPEN lane's session reached the closer: ${call.sessionId}`);
    assert.ok(!emSessions.includes(String(call.sessionId)), `an EM session reached the closer: ${call.sessionId}`);
    if (call.liveness !== 'live') continue;
    perTick.set(call.tick, (perTick.get(call.tick) || 0) + 1);
  }
  for (const [tick, live] of perTick) {
    assert.ok(live <= LANE_CLOSE_MAX_PER_TICK, `tick ${tick} closed ${live} live sessions (budget ${LANE_CLOSE_MAX_PER_TICK})`);
  }
  assert.ok(perTick.size >= 2, 'the live orphans really did drain across ticks, not in one unbudgeted burst');
  assert.equal(h.calls.filter((call) => call.synthetic).length, 1, 'the one unbound member closed through its synthetic lane');
  assert.equal(h.calls.find((call) => call.synthetic).ticketId, 'member:sess-unbound');
  assert.equal(h.calls.every((call) => call.mode === 'auto'), true, 'every close is the automatic follow-through');
});
