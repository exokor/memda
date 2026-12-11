'use strict';

// @test-inputs: ../lib/program/followup-sweep.js ../lib/program/followups.js ../lib/program/followups-flag.js ../lib/program/owner-questions.js ../lib/program/watchdog.js ../lib/program/store-read.js ../lib/program/progress-ledger.js ../lib/storage/program-store.js ../lib/storage/program-followup-store.js ../lib/migrations/v97-program-followups.js

// The
// FOLLOW-UP SWEEP — the EM cadence, the design-lane successor check and the ready-push
// auto-settle, all on one 60 s beat.
//
// Tier: unit. In-memory SQLite only (never a real DB, never the data dir, no port, no child process).
// Every write rides the REAL program store (lib/storage/program-store.js) and the REAL follow-ups core
// (lib/program/followups.js); the event writer is the REAL lib/program/watchdog.js#enqueueProgramEvent,
// so the durable guard is exercised against the production `program_events` insert. The clock is
// injected, so a whole cadence runs without a timer.
//
// Acceptance criteria covered: the pure section's cases, the durable guard, the
// CTM_PROGRAM_FOLLOWUPS flag, and the meta-test that one bad row never stops the others.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createFollowups } = require('../lib/program/followups');
const { enqueueProgramEvent } = require('../lib/program/watchdog');
const { ENDED_PROGRAM_CLOSE_WINDOW_MS } = require('../lib/program/watchdog');
const {
  createFollowupSweep, openOwnerQuestionIds, isOwnerBlocked,
  FOLLOWUP_OPEN_NEXT_STEP, DESIGN_NO_NEXT_NEXT_STEP, SETTLE_NOTE_LANE_ENDED,
  REMIND_AGES_MS,
} = require('../lib/program/followup-sweep');
const { openFollowupsSection } = require('../lib/program/progress-ledger');
// At the tick level: the REAL ledger tick (its own beat) over the same in-memory world, so the
// open-follow-up section is proved through the production composer, not the pure function alone.
const { createEventRouter } = require('../lib/program/events');
const { createProgressLedgerTick } = require('../lib/program/watchdog-wiring');

const AT_MS = Date.parse('2026-12-05T10:00:00.000Z');
const PID = 'prog-sweep';
const EM = 'ctm-sweep-em';
const MIN = 60_000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const LONG = 'a long enough follow-up text';

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

/**
 * One program on a fresh in-memory handle: the program tables via the real store, the owner_questions
 * table (v70's shape, trimmed to what the sweep reads) and a recording event log. `now` is a mutable
 * clock the caller advances.
 */
function world({ programState = 'active' } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  db.exec(`CREATE TABLE IF NOT EXISTS owner_questions (
    id TEXT PRIMARY KEY, program_id TEXT, state TEXT NOT NULL DEFAULT 'open', followup_id TEXT)`);
  store.mutate('programCreate', {
    id: PID, slug: 'sweep', title: 'sweep', emCtmSessionId: EM, charter: {}, createdAt: AT_MS,
  });
  if (programState !== 'active') db.prepare('UPDATE programs SET state = ? WHERE id = ?').run(programState, PID);
  const events = [];
  const clock = { t: AT_MS };
  return { db, store, events, clock };
}

/** The real follow-ups core over the store's mutation, with the world's clock. */
function core(w, extra = {}) {
  return createFollowups({ store: w.store.mutate, now: () => w.clock.t, ...extra });
}

/**
 * The sweep under test. `writer` records every event AND writes it through the real
 * `enqueueProgramEvent` (so the durable guard sees production rows); pass `writer` to substitute a
 * throwing writer for the meta-test.
 */
function sweepFor(w, fu, { emTarget = EM, writer = null } = {}) {
  const record = writer || (async (store, programId, target, kind, payload, at) => enqueueProgramEvent(store, programId, target, kind, payload, at));
  return createFollowupSweep({
    store: w.store.mutate,
    db: () => w.db,
    followups: fu,
    enqueueProgramEvent: async (store, programId, target, kind, payload, at) => {
      w.events.push({ programId, target, kind, payload, at });
      return record(store, programId, target, kind, payload, at);
    },
    emTargetFor: () => emTarget,
    now: () => w.clock.t,
    log: { error() {} },
  });
}

/** The open-follow-up rows: the sweep's own read (state = 'open', oldest first). */
function openRows(w) { return w.db.prepare("SELECT * FROM program_followups WHERE state = 'open' ORDER BY created_at ASC, rowid ASC").all(); }
function eventRows(w) { return w.db.prepare('SELECT * FROM program_events ORDER BY id ASC').all().map((r) => ({ ...r, payload: JSON.parse(r.payload_json) })); }
/** The events ACTUALLY WRITTEN to program_events (a throwing writer's row never lands there). */
function writtenEvents(w, reason) { return eventRows(w).filter((e) => e.payload && e.payload.reason === reason); }
function openEvents(w) { return writtenEvents(w, 'followup_open'); }
function designEvents(w) { return writtenEvents(w, 'design_lane_no_next_step'); }

/** A program_lanes row with the columns the sweep reads (ticket_id, program_id, slug, lane_class, ended). */
function addLane(w, { ticketId, slug = ticketId, laneClass = 'design', ended = null, sessionId = null }) {
  w.db.prepare(`INSERT OR REPLACE INTO program_lanes
      (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
       ctm_session_id, model_choice_json, ended_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'multi_wp', 's', 'src', '/repo', ?, '{}', ?, ?, ?)`)
    .run(ticketId, PID, slug, slug, laneClass, sessionId, ended, new Date(AT_MS).toISOString(), new Date(AT_MS).toISOString());
}

function addOpen(w, fu, over = {}) {
  return fu.add({ programId: PID, sourceKind: 'em', kind: 'implement', text: LONG, ...over });
}

// --- The EM cadence ------------------------------------------------------------------------

test('an unblocked open follow-up fires at 30 min, not at 29, not again at 31, then at 2 h', async () => {
  const w = world();
  const fu = core(w);
  const { id } = await addOpen(w, fu);
  const sweep = sweepFor(w, fu);

  w.clock.t = AT_MS + 29 * MIN;
  await sweep.tick();
  assert.equal(openEvents(w).length, 0, 'nothing at 29 min');
  assert.equal(openRows(w)[0].push_count, 0);

  w.clock.t = AT_MS + 30 * MIN;
  await sweep.tick();
  assert.equal(openEvents(w).length, 1, 'one row at 30 min');
  assert.equal(openEvents(w)[0].payload.id, `followup_open:${id}:0`, 'the id carries push_count 0');
  assert.equal(openEvents(w)[0].payload.reason, 'followup_open');
  assert.equal(openEvents(w)[0].payload.next_step, FOLLOWUP_OPEN_NEXT_STEP);
  assert.match(openEvents(w)[0].payload.detail, /^implement: a long enough follow-up text \(from lane EM\), open 30m$/, 'the detail names kind, text, lane and age');
  assert.equal(openRows(w)[0].push_count, 1, 'markPushed advanced the count');

  w.clock.t = AT_MS + 31 * MIN;
  await sweep.tick();
  assert.equal(openEvents(w).length, 1, 'a second tick at the same age writes nothing');
  assert.equal(openRows(w)[0].push_count, 1);

  w.clock.t = AT_MS + 2 * HOUR;
  await sweep.tick();
  assert.equal(openEvents(w).length, 2, 'the 2 h step fires');
  assert.equal(openEvents(w)[1].payload.id, `followup_open:${id}:1`, 'the id carries push_count 1');
  assert.equal(openRows(w)[0].push_count, 2);
});

test('past the 4th age a row goes out every day, with no cap at 8', async () => {
  const w = world();
  const fu = core(w);
  await addOpen(w, fu);
  const sweep = sweepFor(w, fu);

  // The four schedule ages, then one per day: 30 m, 2 h, 6 h, 24 h, 48 h, 72 h, 96 h, 120 h, 144 h…
  const at = [30 * MIN, 2 * HOUR, 6 * HOUR, 24 * HOUR, 48 * HOUR, 72 * HOUR, 96 * HOUR, 120 * HOUR, 144 * HOUR, 168 * HOUR];
  for (let i = 0; i < at.length; i += 1) {
    w.clock.t = AT_MS + at[i];
    await sweep.tick();
    assert.equal(openEvents(w).length, i + 1, `row ${i + 1} fired at ${at[i] / HOUR}h`);
  }
  assert.equal(openRows(w)[0].push_count, at.length, '10 pushes — well past 8, no cap');
  assert.equal(openEvents(w)[9].payload.id, `followup_open:${openRows(w)[0].id}:9`);
});

// --- owner-blocked -------------------------------------------------------------------------

test('a needs_owner follow-up whose question is open is silent; once answered the clock re-bases', async () => {
  const w = world();
  const fu = core(w);
  const added = await addOpen(w, fu, { kind: 'push', sourceKind: 'em', text: 'push the branch once the owner says go' });
  // Simulate the link: the row names an OPEN owner question. The real v70 table is what exists
  // (the store's ladder creates it), so every NOT NULL column is supplied.
  w.db.prepare(`INSERT INTO owner_questions
      (id, asker_session_id, program_id, question_text, question_norm, state, asked_at_ms, schedule_base_ms, followup_id)
     VALUES ('oq_x', 'ctm-sess', ?, 'push it?', 'push it', 'open', ?, ?, ?)`).run(PID, AT_MS, AT_MS, added.id);
  w.db.prepare('UPDATE program_followups SET needs_owner = 1, owner_question_id = ? WHERE id = ?').run('oq_x', added.id);
  const sweep = sweepFor(w, fu);

  w.clock.t = AT_MS + 2 * HOUR;
  await sweep.tick();
  assert.equal(openEvents(w).length, 0, 'owner-blocked: the owner question reminds, not the EM');
  assert.equal(openRows(w)[0].push_count, 0, 'the cadence never advanced');

  // The owner answers: the hook re-bases the clock to the answer time.
  const answeredAt = AT_MS + 3 * HOUR;
  w.db.prepare("UPDATE owner_questions SET state = 'answered' WHERE id = 'oq_x'").run();
  const res = await fu.onOwnerQuestionClosed({ questionId: 'oq_x', followupId: added.id, closeKind: 'answered', at: answeredAt });
  assert.equal(res.ok, true);
  assert.equal(Number(openRows(w)[0].clock_base_ms), answeredAt, 'the clock re-based to the answer');

  // Still inside 30 min of the NEW base — nothing; past it — exactly one row.
  w.clock.t = answeredAt + 29 * MIN;
  await sweep.tick();
  assert.equal(openEvents(w).length, 0, 'no row 29 min after the answer');
  w.clock.t = answeredAt + 30 * MIN;
  await sweep.tick();
  assert.equal(openEvents(w).length, 1, 'the cadence restarted from the new clock_base_ms');
});

// --- The design-lane successor check -------------------------------------------------------

test('a completed design lane with no next-step keys raises exactly ONE row across three ticks', async () => {
  const w = world();
  const fu = core(w);
  addLane(w, { ticketId: 'lane_d1', slug: 'design-one', ended: JSON.stringify({ outcome: 'completed', at: new Date(AT_MS).toISOString() }) });
  const sweep = sweepFor(w, fu);

  for (let i = 0; i < 3; i += 1) {
    w.clock.t = AT_MS + i * HOUR;
    await sweep.tick();
  }
  assert.equal(designEvents(w).length, 1, 'the durable guard keeps it to one row ever');
  assert.equal(eventRows(w).filter((r) => r.payload.reason === 'design_lane_no_next_step').length, 1, 'and one program_events row');
  assert.equal(designEvents(w)[0].payload.id, 'design_no_next:lane_d1');
  assert.equal(designEvents(w)[0].payload.next_step, DESIGN_NO_NEXT_NEXT_STEP);
  assert.equal(designEvents(w)[0].payload.ticket_id, 'lane_d1');
});

test('a lane ended 8 days ago, a waiver, and a non-completed outcome all raise nothing', async () => {
  const w = world();
  const fu = core(w);
  addLane(w, { ticketId: 'lane_old', ended: JSON.stringify({ outcome: 'completed', at: new Date(AT_MS - ENDED_PROGRAM_CLOSE_WINDOW_MS - DAY).toISOString() }) });
  addLane(w, { ticketId: 'lane_waived', ended: JSON.stringify({ outcome: 'completed', at: new Date(AT_MS).toISOString(), next_step_waiver: 'nothing to do' }) });
  addLane(w, { ticketId: 'lane_failed', ended: JSON.stringify({ outcome: 'failed', at: new Date(AT_MS).toISOString() }) });
  const sweep = sweepFor(w, fu);
  await sweep.tick();
  assert.equal(designEvents(w).length, 0, 'none of the three qualifies');
});

test('a lane that carries its own next_step raises nothing; adopted_closed does', async () => {
  const w = world();
  const fu = core(w);
  addLane(w, { ticketId: 'lane_next', ended: JSON.stringify({ outcome: 'completed', at: new Date(AT_MS).toISOString(), next_step: 'file the successor' }) });
  addLane(w, { ticketId: 'lane_adopted', ended: JSON.stringify({ outcome: 'adopted_closed', at: new Date(AT_MS).toISOString() }) });
  const sweep = sweepFor(w, fu);
  await sweep.tick();
  assert.equal(designEvents(w).length, 1, 'only the adopted_closed lane is owed a next step');
  assert.equal(designEvents(w)[0].payload.id, 'design_no_next:lane_adopted');
});

// --- the ready-push pass -----------------------------------------------------------------

// The ready-push pass: `laneGrantUsed`'s private SQL (a
// consumed grant on the LANE's session) is replaced by the push guard's own non-consuming matcher, and
// coverage now means "a USABLE grant covers it". A spent/revoked/expired grant is therefore NOT
// coverage: nothing changes, and the owner is still asked. (The covered case — needs_owner drops and
// the linked question is withdrawn — needs the real owner_questions columns and lives in
// tests/owner-question-no-action.test.js.)
test('a lane_ready_push whose grant was CONSUMED is not coverage — it stays open, still the owner\'s', async () => {
  const w = world();
  const fu = core(w);
  addLane(w, { ticketId: 'lane_g', laneClass: 'implementation', sessionId: 'sess-lane-g' });
  const added = await addOpen(w, fu, { sourceKind: 'lane_ready_push', sourceTicketId: 'lane_g', sourceRef: 'sha1', kind: 'push', text: 'push lane_g (sha1) once the owner says go' });
  const sweep = sweepFor(w, fu);

  // No grant yet — the push stays open, and the guard pushes the EM (it is past 30 min).
  w.clock.t = AT_MS + HOUR;
  await sweep.tick();
  assert.equal(String((await fu.get({ id: added.id })).state), 'open');
  assert.equal(openEvents(w).length, 1, 'the cadence still runs while the push is open');

  // The grant the push was made under is SPENT (state 'consumed', one use used). That is the exact row
  // the old laneGrantUsed matched — and it no longer settles anything.
  w.db.prepare(`INSERT INTO program_grants
      (id, program_id, grantee_session_id, requested_by, action, target_json, state, expires_at, max_uses, consumed_uses, created_at, updated_at)
     VALUES ('g1', ?, 'sess-lane-g', 'em', 'git_push', '{}', 'consumed', '2026-12-06T00:00:00.000Z', 1, 1, ?, ?)`)
    .run(PID, new Date(AT_MS).toISOString(), new Date(AT_MS).toISOString());
  await sweep.tick();
  const spent = await fu.get({ id: added.id });
  assert.equal(spent.state, 'open', 'a spent grant never settles a push');
  assert.equal(Number(spent.needs_owner), 1, 'and never drops the owner flag');
  assert.equal(spent.settle_note, null, 'nothing was written (settle_note stays NULL)');
});

test('a lane_ready_push settles done by ctm once its source lane has ended', async () => {
  const w = world();
  const fu = core(w);
  addLane(w, { ticketId: 'lane_e', laneClass: 'implementation', sessionId: 'sess-lane-e' });
  const added = await addOpen(w, fu, { sourceKind: 'lane_ready_push', sourceTicketId: 'lane_e', sourceRef: 'sha2', kind: 'push', text: 'push lane_e (sha2) once the owner says go' });
  const sweep = sweepFor(w, fu);
  w.db.prepare('UPDATE program_lanes SET ended_json = ? WHERE ticket_id = ?')
    .run(JSON.stringify({ outcome: 'failed', at: new Date(AT_MS).toISOString() }), 'lane_e');
  await sweep.tick();
  const settled = await fu.get({ id: added.id });
  assert.equal(settled.state, 'done', 'the ended lane makes the push moot');
  assert.equal(settled.settled_by, 'ctm');
  assert.equal(settled.settle_note, SETTLE_NOTE_LANE_ENDED);
  assert.equal(openEvents(w).length, 0, 'a settled row is never pushed');
});

// --- The pure ledger section ---------------------------------------------------------------

test('openFollowupsSection lists a follow-up and marks needs_em only after 30 min when unblocked', () => {
  const rows = [
    { id: 'fu_1', kind: 'implement', text: 'do the next thing', sourceTicketId: 'lane_a', needsOwner: 0, ownerQuestionId: null, clockBaseMs: AT_MS },
    { id: 'fu_2', kind: 'push', text: 'push it', sourceTicketId: null, needsOwner: 1, ownerQuestionId: 'oq_open', clockBaseMs: AT_MS },
  ];
  const early = openFollowupsSection(rows, AT_MS + 10 * MIN, new Set(['oq_open']));
  assert.equal(early.length, 2);
  assert.equal(early[0].needs_em, false, 'under 30 min is not yet the EM\'s');
  assert.equal(early[0].source_lane, 'lane_a');
  assert.equal(early[1].source_lane, null);
  assert.equal(early[1].needs_em, false, 'owner-blocked is never the EM\'s');

  const late = openFollowupsSection(rows, AT_MS + 31 * MIN, new Set(['oq_open']));
  assert.equal(late[0].needs_em, true, 'unblocked and past 30 min needs the EM');
  assert.equal(late[0].age_ms, 31 * MIN);
  assert.equal(late[1].needs_em, false, 'still owner-blocked');

  // The blocker is answered → no longer owner-blocked → needs_em.
  const answered = openFollowupsSection([rows[1]], AT_MS + 31 * MIN, new Set());
  assert.equal(answered[0].needs_em, true, 'an answered question no longer blocks');
});

test('openOwnerQuestionIds + isOwnerBlocked are the shared rule', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec("CREATE TABLE owner_questions (id TEXT PRIMARY KEY, state TEXT NOT NULL)");
  db.prepare("INSERT INTO owner_questions (id, state) VALUES ('q_open', 'open'), ('q_done', 'answered')").run();
  const open = openOwnerQuestionIds(db);
  assert.deepEqual([...open], ['q_open']);
  assert.equal(isOwnerBlocked({ needs_owner: 1, owner_question_id: 'q_open' }, open), true);
  assert.equal(isOwnerBlocked({ needs_owner: 1, owner_question_id: 'q_done' }, open), false, 'an answered question does not block');
  assert.equal(isOwnerBlocked({ needs_owner: 0, owner_question_id: 'q_open' }, open), false, 'not a needs-owner row');
  assert.equal(isOwnerBlocked({ needs_owner: 1, owner_question_id: null }, open), false, 'no linked question is not blocked');
});

// --- the flag -------------------------------------------------------------------------------------

test('the flag: with CTM_PROGRAM_FOLLOWUPS=0 no tick reads or writes anything', async () => {
  const saved = process.env.CTM_PROGRAM_FOLLOWUPS;
  process.env.CTM_PROGRAM_FOLLOWUPS = '0';
  try {
    const w = world();
    const fu = core(w);
    const added = await addOpen(w, fu);
    addLane(w, { ticketId: 'lane_flag', ended: JSON.stringify({ outcome: 'completed', at: new Date(AT_MS).toISOString() }) });
    const sweep = sweepFor(w, fu);
    w.clock.t = AT_MS + 2 * HOUR;
    const summary = await sweep.tick();
    assert.deepEqual(summary, { em: 0, successor: 0, settled: 0, skipped: 'flag_off' });
    assert.equal(w.events.length, 0, 'nothing was enqueued');
    assert.equal(eventRows(w).length, 0, 'nothing was written');
    assert.equal(String((await fu.get({ id: added.id })).state), 'open');
    assert.equal(openRows(w)[0].push_count, 0);
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_FOLLOWUPS;
    else process.env.CTM_PROGRAM_FOLLOWUPS = saved;
  }
});

// --- meta: one bad row never stops the others -----------------------------------------------------

test('meta: a writer that throws on one item still processes the next, and tick() resolves', async () => {
  const w = world();
  const fu = core(w);
  await addOpen(w, fu, { text: 'the first follow-up that will throw' });
  await addOpen(w, fu, { text: 'the second follow-up that must still fire' });
  addLane(w, { ticketId: 'lane_meta', ended: JSON.stringify({ outcome: 'completed', at: new Date(AT_MS).toISOString() }) });
  // The writer throws on the FIRST follow-up only.
  const writer = async (store, programId, target, kind, payload, at) => {
    if (payload && payload.reason === 'followup_open' && payload.followup_id === openRows(w)[0].id) throw new Error('writer boom');
    return enqueueProgramEvent(store, programId, target, kind, payload, at);
  };
  const sweep = sweepFor(w, fu, { writer });
  w.clock.t = AT_MS + 2 * HOUR;
  const summary = await sweep.tick(); // must resolve, never reject
  assert.equal(summary.em, 1, 'the second follow-up was still pushed');
  assert.equal(summary.successor, 1, 'and the successor check still ran');
  assert.equal(openEvents(w).length, 1);
  assert.equal(designEvents(w).length, 1);
  // The failed row was NOT advanced: its push_count is still 0, so the next tick retries it.
  assert.equal(openRows(w)[0].push_count, 0, 'the throwing row kept its push_count');
  assert.equal(openRows(w)[1].push_count, 1);
});

// --- unlisted shapes ------------------------------------------------------------------------------

test('unlisted: a missing store/followups/enqueueProgramEvent throws a TypeError at construction', () => {
  assert.throws(() => createFollowupSweep({}), /store/);
  assert.throws(() => createFollowupSweep({ store: () => {} }), /followups/);
  assert.throws(() => createFollowupSweep({ store: () => {}, followups: {} }), /enqueueProgramEvent/);
});

test('unlisted: the sweep tolerates a not-yet-configured followups getter (returns null)', async () => {
  const w = world();
  const sweep = createFollowupSweep({
    store: w.store.mutate,
    db: () => w.db,
    followups: () => null,
    enqueueProgramEvent: async () => null,
    now: () => w.clock.t,
    log: { error() {} },
  });
  const summary = await sweep.tick();
  assert.deepEqual(summary, { em: 0, successor: 0, settled: 0 });
});

test('REMIND_AGES_MS is re-exported from the sweep (the one copy)', () => {
  assert.deepEqual([...REMIND_AGES_MS], [30 * MIN, 2 * HOUR, 6 * HOUR, 24 * HOUR]);
});

// --- At the tick level: the rendered ledger --------------------------------------------------
//
// The ledger is per-LANE; a follow-up belongs to the PROGRAM and outlives the lane that filed
// it, so the incident's exact shape — a program whose design lane ENDED leaving one open — must still
// be reported, with no open lane at all. The section is ADDITIVE: a program with no open follow-up
// keeps the earlier payload key-for-key.

/** The real ledger tick over the world, with the real event router and a fake clock. */
function ledgerTick(w, t) {
  const router = createEventRouter({
    store: w.store.mutate, db: w.db, now: () => t, sessionAlive: () => true, isIdle: () => true,
    env: {}, submit: async () => ({ ok: true }),
  });
  return createProgressLedgerTick({ db: () => w.db, router, now: () => t, env: {}, readLandingJob: null, silenceReaders: null });
}

function ledgerRows(w) {
  return w.db.prepare("SELECT * FROM program_events WHERE kind = 'program.ledger' ORDER BY id ASC").all()
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

/** File one open follow-up for the world's program through the real store op. */
function fileFollowup(w, over = {}) {
  return w.store.mutate('programFollowupAdd', {
    id: 'fu_ledger00000001', programId: PID, sourceKind: 'lane_end', sourceTicketId: 'lane_gone',
    kind: 'implement', text: 'do the next thing the ended lane left behind', needsOwner: false,
    clockBaseMs: AT_MS, createdAt: AT_MS, ...over,
  });
}

test('a program with only an open follow-up (no open lane) is reported with needs_em after 30 min', async () => {
  const w = world();
  fileFollowup(w);
  await ledgerTick(w, AT_MS + 31 * MIN).tickOnce();
  const payload = ledgerRows(w)[0].payload;
  assert.equal(payload.followups_open, 1, 'the follow-up alone makes the program reportable');
  assert.equal(payload.followups.length, 1);
  assert.equal(payload.followups[0].id, 'fu_ledger00000001');
  assert.equal(payload.followups[0].kind, 'implement');
  assert.equal(payload.followups[0].source_lane, 'lane_gone', 'the ended lane still names the source');
  assert.equal(payload.followups[0].age_ms, 31 * MIN);
  assert.equal(payload.followups[0].needs_em, true, 'unblocked and past the first step');
});

test('a follow-up under 30 min, and one whose owner question is open, are not needs_em', async () => {
  const w = world();
  fileFollowup(w, { id: 'fu_ledger0000000a', text: 'a young follow-up that is not due yet' });
  fileFollowup(w, { id: 'fu_ledger0000000b', kind: 'go', needsOwner: true, text: 'an owner-blocked follow-up awaiting an answer' });
  w.db.prepare(`INSERT INTO owner_questions
      (id, asker_session_id, program_id, question_text, question_norm, state, asked_at_ms, schedule_base_ms, followup_id)
     VALUES ('oq_block', 'ctm-sess', ?, 'go?', 'go', 'open', ?, ?, 'fu_ledger0000000b')`).run(PID, AT_MS, AT_MS);
  w.store.mutate('programFollowupUpdate', { id: 'fu_ledger0000000b', patch: { ownerQuestionId: 'oq_block', updatedAt: new Date(AT_MS).toISOString() } });
  await ledgerTick(w, AT_MS + 10 * MIN).tickOnce();
  const byId = Object.fromEntries(ledgerRows(w)[0].payload.followups.map((f) => [f.id, f]));
  assert.equal(byId.fu_ledger0000000a.needs_em, false, 'under 30 min is not yet the EM\'s');
  assert.equal(byId.fu_ledger0000000b.needs_em, false, 'owner-blocked is never the EM\'s');

  // The owner answers → the blocker is gone; past 30 min the unblocked row is the EM's.
  w.db.prepare("UPDATE owner_questions SET state = 'answered' WHERE id = 'oq_block'").run();
  const w2 = world();
  fileFollowup(w2);
  await ledgerTick(w2, AT_MS + 31 * MIN).tickOnce();
  assert.equal(ledgerRows(w2)[0].payload.followups[0].needs_em, true);
});

test('with no open follow-up the payload is byte-identical to the earlier shape', async () => {
  const w = world();
  // One open lane, so the program reports even without a follow-up.
  addLane(w, { ticketId: 'lane_live', laneClass: 'implementation', sessionId: 'sess-tl-1' });
  w.store.mutate('programMemberUpsert', { ctmSessionId: 'sess-tl-1', programId: PID, role: 'tl', ticketId: 'lane_live', joinedAt: new Date(AT_MS).toISOString() });
  await ledgerTick(w, AT_MS).tickOnce();
  const payload = ledgerRows(w)[0].payload;
  // The pre-change key set, exactly (`changed` is the quiet-row field): the two follow-up keys are
  // added ONLY when there is one.
  assert.deepEqual(Object.keys(payload).sort(),
    ['at', 'changed', 'dropped_rows', 'lanes', 'needs_em_count', 'reason', 'suppressed_count', 'tick_ms']);
  assert.equal('followups' in payload, false);
  assert.equal('followups_open' in payload, false);
});
