'use strict';

// A lane question on an ENDED
// lane never escalates, and the EM can settle a row the watchdog already escalated.
//
// One real program store over an in-memory core handle (the same fixture every program-store unit test
// uses — see tests/program-report.test.js#openQuestionWorld); a real watchdog tick; the real
// payload reader. No port, no child process, no require('../db').
//
//   A lane with an open blocking question is ended → the question is `withdrawn`, and a watchdog
//          tick past due_at escalates nothing (no attention row).
//   A due question whose lane ended before the tick (the end did not settle it) → the tick
//          settles it `withdrawn`, not `escalated`, and enqueues nothing.
//   lane_answer on an `escalated` row → `answered`, and the row is gone from the program
//          payload's open/escalated list.
//   lane_answer on a `defaulted` row → still `question_not_open`.
//   The memda_program_lane_message description names memda_program_lane_answer.
//
// A CTM withdrawal carries `decided_by IS NULL` (nobody decided it) and `settled_at` = the writer's
// instant: the v68 CHECK already allows NULL, so no migration is needed.
//
// @test-inputs: ../lib/storage/program-store.js ../lib/storage/program-peer-store.js ../lib/program/watchdog.js ../lib/program/lane-decision-doors.js ../lib/program/program-ops.js ../lib/program/store-read.js ../lib/program/payload-program.js ../lib/program/events.js ../lib/migrations/v68-program-questions.js ../../agent/lib/program-tools.js

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore, programQuestionGet, listOpenQuestions } = require('../lib/storage/program-store');
const { createEventRouter } = require('../lib/program/events');
const { createWatchdog } = require('../lib/program/watchdog');
const { laneAnswer } = require('../lib/program/program-ops');
const { annotateProgramRows } = require('../lib/program/payload-program');

const T0 = Date.parse('2026-12-05T23:00:00.000Z');
const ASKED_AT = new Date(T0).toISOString();
// The deadline: asked_at + 10 min (lib/program/report.js#LANE_QUESTION_EM_MS).
const LANE_QUESTION_EM_MS = 600_000;
const ENDED_AT = new Date(T0 + 20_000).toISOString();

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

/**
 * A program with one EM and one TL lane over a fresh in-memory core handle — the shared program-store
 * fixture. `ensureOnce` creates the ledger tables; the payload's query LEFT JOINs `ctm_sessions`, so a
 * minimal one is created here too.
 */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = store.mutate('programCreate', {
    slug: 'prog-q', title: 'Program Q', emCtmSessionId: 'sess-em', charterJson: '{}', createdAt: ASKED_AT,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', joinedAt: ASKED_AT });
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-1', title: 'Lane 1', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: 'sess-tl-1', createdAt: ASKED_AT,
  }).ticket_id;
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-tl-1', programId, role: 'tl', ticketId, joinedAt: ASKED_AT });
  const clock = { ms: T0 };
  const deps = { db, mutate, now: () => new Date(clock.ms) };
  return { db, store, mutate, programId, em: 'sess-em', ticketId, session: 'sess-tl-1', clock, deps };
}

/** File an OPEN ledger row directly, so due_at is exact and there is no report/event noise. */
function ask(w, { id = 'q_0000000000000001', blocking = true, dueAt = new Date(T0 + LANE_QUESTION_EM_MS).toISOString() } = {}) {
  w.mutate('programQuestionInsert', {
    id, ticketId: w.ticketId, question: 'Can I drop the old branch?', defaultChoice: 'no',
    blocking, blockingReason: blocking ? 'irreversible' : null, askedAt: ASKED_AT, dueAt,
  });
  return id;
}

/** End the lane through the store's own lane-end write (the op every EM lane end uses). */
function endLane(w, at = ENDED_AT) {
  w.mutate('programLaneUpdate', {
    ticketId: w.ticketId, endedJson: JSON.stringify({ at, by: 'em', outcome: 'stopped' }), updatedAt: at,
  });
}

/** A real watchdog over the same store/handle/clock, collecting its EM alerts. */
function watchdogFor(w) {
  const alerts = [];
  const router = createEventRouter({ store: w.mutate, db: w.db, now: () => w.clock.ms });
  const watchdog = createWatchdog({
    store: w.mutate, db: w.db, now: () => w.clock.ms, lastActivityAt: () => null,
    router: {
      onWatchdogAlert: async ({ programId, alert }) => { alerts.push({ programId, alert }); return 1; },
      onLaneQuestion: router.onLaneQuestion,
    },
  });
  return { watchdog, alerts };
}

function eventsOf(db, kind) {
  return db.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC').all(kind)
    .map((row) => ({ ...row, payload: JSON.parse(String(row.payload_json)) }));
}

/** The value the payload stamps on one session row (the lane chip reader). `force` re-reads past
 * the 30 s cache, so a case can assert the payload both before and after a settle on one handle. */
function programOf(db, sessionId) {
  const rows = [{ id: sessionId }];
  annotateProgramRows(rows, { db, force: true });
  return rows[0].program;
}

async function throwCode(fn) {
  try { await fn(); return null; } catch (error) { return error.code || error.message; }
}


test('ending a lane withdraws its open blocking question; a later tick escalates nothing', async () => {
  const w = world();
  const id = ask(w, { blocking: true });

  endLane(w);
  const row = programQuestionGet(w.db, id);
  assert.equal(row.state, 'withdrawn', 'the end withdrew the still-open question');
  assert.equal(row.decidedBy, null, 'nobody decided it — decided_by is NULL, as the v68 CHECK allows');
  assert.equal(row.settledAt, ENDED_AT, 'settled_at is the end instant');

  // A tick PAST due_at has nothing to escalate: no attention row, no EM alert.
  w.clock.ms = T0 + LANE_QUESTION_EM_MS + 1;
  const { watchdog, alerts } = watchdogFor(w);
  await watchdog.tickOnce();
  assert.equal(programQuestionGet(w.db, id).state, 'withdrawn', 'the withdrawn row never moves again');
  assert.equal(eventsOf(w.db, 'attention').length, 0, 'no owner-visible attention row');
  assert.equal(alerts.length, 0, 'no EM escalation line');
});


test('a due question filed after the lane ended is withdrawn by the tick, not escalated', async () => {
  const w = world();
  endLane(w); // the lane ends FIRST; the end sees no question to settle
  const id = ask(w, { blocking: true, dueAt: new Date(T0).toISOString() }); // filed open, already due
  assert.equal(programQuestionGet(w.db, id).state, 'open', 'the row is open and due');

  w.clock.ms = T0 + LANE_QUESTION_EM_MS + 1;
  const { watchdog, alerts } = watchdogFor(w);
  await watchdog.tickOnce();

  const row = programQuestionGet(w.db, id);
  assert.equal(row.state, 'withdrawn', 'the backstop settles it withdrawn');
  assert.equal(row.decidedBy, null);
  assert.equal(eventsOf(w.db, 'attention').length, 0, 'the backstop never escalates');
  assert.equal(alerts.length, 0, 'and sends nothing');
});

// --- the second lane-end writer -----------------------------------------------------------------

test('programAdoptCompensate (a dropped adopt) withdraws the lane\'s open questions in its own transaction', () => {
  const w = world();
  const id = ask(w, { blocking: true });

  // The member refuses, so the whole adopt compensates and the lane ends `dropped`.
  w.mutate('programAdoptCompensate', { ticketId: w.ticketId, code: 'member_refused', updatedAt: ENDED_AT });

  const row = programQuestionGet(w.db, id);
  assert.equal(row.state, 'withdrawn', 'the dropped lane left no open question behind');
  assert.equal(row.decidedBy, null);
  assert.equal(row.settledAt, ENDED_AT, 'settled_at is the compensate instant');
});


test('lane_answer settles an ESCALATED row answered, and it leaves the payload question list', async () => {
  const w = world();
  const id = ask(w, { blocking: true });
  // The watchdog's own escalation, through the store guard (open → escalated).
  w.mutate('programQuestionSettle', { id, state: 'escalated', settledAt: ASKED_AT });
  assert.equal(programQuestionGet(w.db, id).state, 'escalated');
  assert.equal(programOf(w.db, w.session).question.state, 'escalated', 'an escalated row is on the payload');

  const result = await laneAnswer(
    { callerSessionId: w.em, questionIds: [id], answer: 'yes, drop it' },
    { db: w.db, mutate: w.mutate, now: () => new Date(w.clock.ms) },
  );
  assert.deepEqual(result.answered, [id]);

  const row = programQuestionGet(w.db, id);
  assert.equal(row.state, 'answered');
  assert.equal(row.answer, 'yes, drop it');
  // Gone from the open/escalated list the payload draws from.
  assert.equal(listOpenQuestions(w.db, { ticketId: w.ticketId }).length, 0);
  assert.ok(!Object.prototype.hasOwnProperty.call(programOf(w.db, w.session), 'question'),
    'a settled row is nobody\'s chip');
});


test('lane_answer on a DEFAULTED row is still refused question_not_open', async () => {
  const w = world();
  const id = ask(w, { blocking: false });
  w.mutate('programQuestionSettle', { id, state: 'defaulted', decidedBy: 'default', settledAt: ASKED_AT });
  assert.equal(programQuestionGet(w.db, id).state, 'defaulted');

  const code = await throwCode(() => laneAnswer(
    { callerSessionId: w.em, questionIds: [id], answer: 'too late' },
    { db: w.db, mutate: w.mutate, now: () => new Date(w.clock.ms) },
  ));
  assert.equal(code, 'question_not_open');
  assert.equal(programQuestionGet(w.db, id).state, 'defaulted', 'the refusal wrote nothing');
});


test('memda_program_lane_message tells the EM to answer open questions via lane_answer', () => {
  // Read the SOURCE by path rather than `require('@memda/agent/...')`: a worktree's node_modules
  // symlinks @memda/agent to the MAIN checkout, so a workspace require here would read the wrong copy.
  const source = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', '..', 'agent', 'lib', 'program-tools.js'), 'utf8');
  const start = source.indexOf("name: 'memda_program_lane_message'");
  assert.ok(start >= 0, 'the lane_message tool is declared');
  const description = source.slice(start, source.indexOf('inputSchema', start));
  assert.match(description, /A message settles NO question/);
  assert.match(description, /memda_program_lane_answer/, 'the description names the door that settles a question');
});

// --- the store guard itself ------------------------------------------------------------------------

test('the store guard allows escalated → answered/withdrawn and nothing else from escalated', () => {
  const w = world();
  const a = ask(w, { id: 'q_000000000000000a' });
  w.mutate('programQuestionSettle', { id: a, state: 'escalated', settledAt: ASKED_AT });
  assert.equal(w.mutate('programQuestionSettle', { id: a, state: 'answered', answer: 'ok', decidedBy: 'em', settledAt: ASKED_AT }).changed, 1);

  const b = ask(w, { id: 'q_000000000000000b' });
  w.mutate('programQuestionSettle', { id: b, state: 'escalated', settledAt: ASKED_AT });
  assert.equal(w.mutate('programQuestionSettle', { id: b, state: 'withdrawn', settledAt: ASKED_AT }).changed, 1);
  assert.equal(programQuestionGet(w.db, b).decidedBy, null, 'a CTM-style withdrawal leaves decided_by NULL');

  // An escalated row may NOT be defaulted again.
  const c = ask(w, { id: 'q_000000000000000c' });
  w.mutate('programQuestionSettle', { id: c, state: 'escalated', settledAt: ASKED_AT });
  assert.equal(w.mutate('programQuestionSettle', { id: c, state: 'defaulted', decidedBy: 'default', settledAt: ASKED_AT }).changed, 0);
  assert.equal(programQuestionGet(w.db, c).state, 'escalated');
});
