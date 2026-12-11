'use strict';

// @test-inputs: ../lib/program/report.js ../lib/program/lane-orphans.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/program/stage.js ../lib/program/events.js ../lib/program/watchdog.js ../lib/program/board.js ../lib/program/program-ops.js ../lib/program/lane-decision-doors.js ../lib/migrations/v68-program-questions.js ../lib/program/events/

// `program_report`'s
// core — the lane is resolved from the CALLER'S SESSION (never from a body field naming a ticket),
// every refusal is a typed ProgramError, and the returned stage is the state the write produced.
//
// The question ledger, the EM answer tool and the 10-minute deadline, plus the
// meta-test ("no question outlives its deadline") — the `question ledger` describe block below
// (folded from the former tests/program-questions.test.js).
//
// Tier: unit. In-memory better-sqlite3 handle driven through the real store, so this file never
// `require('../db')`. No port, no child process; process.env is only touched inside a test body with
// a try/finally restore.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore, listOpenQuestions, programQuestionGet } = require('../lib/storage/program-store');
const {
  recordReport, listReadyPushTargets, parsePushTarget, PUSH_COLUMN,
  SUMMARY_MAX, TRUNCATION_MARKER, clampSummary,
  // The question contract, its two constants and the deadline.
  parseQuestionContract, parseDecision, questionDueAt, LANE_QUESTION_EM_MS, OWNER_TIER_RE,
  // The blocking vocabulary — the folded ledger cases assert each accepted reason.
  BLOCKING_REASONS,
} = require('../lib/program/report');
const { ProgramError } = require('../lib/program/staffing');
const { WAITING_ON_KINDS, WAITING_ON_SHAPES } = require('../lib/program/stage');
const { createEventRouter } = require('../lib/program/events');
const { createWatchdog } = require('../lib/program/watchdog');
const { buildBoard } = require('../lib/program/board');
const { laneAnswer } = require('../lib/program/program-ops');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const AT = '2026-11-05T02:00:00.000Z';

function openWorld({ ctmSessionId = 'sess-tl' } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{}', createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId, createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  store.mutate('programMemberUpsert', {
    ctmSessionId, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  const deps = { db, mutate, now: () => AT };
  return { db, store, mutate, deps, programId, ticketId, ctmSessionId };
}

function laneRow(db, ticketId) {
  return db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
}

// The recorded mutation is async (the production store is a db-owner promise), so the try/catch
// around it must be too: `await fn()` is what turns a rejection into the ProgramError we assert on.
async function throwCode(fn) {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof ProgramError, `expected a ProgramError, got ${error && error.name}: ${error && error.message}`);
    return error.code;
  }
  throw new assert.AssertionError({ message: 'expected a throw' });
}

// --- refusals ------------------------------------------------------------------------------------

test('a session that is not a program TL is refused `not_a_program_session`', async () => {
  const w = openWorld();
  assert.equal(await throwCode(() => recordReport({ ctmSessionId: 'sess-stranger', state: 'progress' }, w.deps)),
    'not_a_program_session');
  assert.equal(await throwCode(() => recordReport({ state: 'progress' }, w.deps)), 'not_a_program_session',
    'a missing session is refused the same way');
});

test('a member with role `em` — or a TL row with no ticket — cannot report', async () => {
  const w = openWorld();
  w.store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em2', programId: w.programId, role: 'em', joinedAt: AT });
  assert.equal(await throwCode(() => recordReport({ ctmSessionId: 'sess-em2', state: 'progress' }, w.deps)),
    'not_a_program_session');

  w.store.mutate('programMemberUpsert', { ctmSessionId: 'sess-tl2', programId: w.programId, role: 'tl', joinedAt: AT });
  assert.equal(await throwCode(() => recordReport({ ctmSessionId: 'sess-tl2', state: 'progress' }, w.deps)),
    'not_a_program_session');
});

// --- The ORPHAN's refusal ------------------------------------------------------
//
// A session
// whose lane was REBOUND to another session used to be refused the generic `not_a_program_session`,
// which told it nothing — so it kept reporting on (and working on) a lane it had lost. It now gets
// `lane_rebound`, naming the lane, the session that holds it and the EM's fix. Every other shape keeps
// today's refusal, message and data.
//
// The fixture is the re-seat's own output: the lane bound to another session, a report from A on it,
// and A's member row left as role 'tl' with ticket_id NULL.

async function throwError(fn) {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof ProgramError, `expected a ProgramError, got ${error && error.name}: ${error && error.message}`);
    return error;
  }
  throw new assert.AssertionError({ message: 'expected a throw' });
}

/** A lane rebound to `bound`, A's earlier report on it, and A left a ticketless TL of the program. */
function orphanWorld({ bound = 'sess-b' } = {}) {
  const w = openWorld();
  w.store.mutate('programLaneRebind', {
    ticketId: w.ticketId, expectedCtmSessionId: w.ctmSessionId, ctmSessionId: bound, updatedAt: AT,
  });
  w.store.mutate('programReportAppend', {
    ticketId: w.ticketId, ctmSessionId: 'sess-a', state: 'progress', summary: 'A was here', at: AT,
  });
  w.store.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-a', programId: w.programId, role: 'tl', ticketId: null, joinedAt: AT,
  });
  return w;
}

test('an orphaned TL is refused `lane_rebound`, naming the lane, the bound session and the fix', async () => {
  const w = orphanWorld();
  const error = await throwError(() => recordReport({ ctmSessionId: 'sess-a', state: 'progress' }, w.deps));

  assert.equal(error.code, 'lane_rebound');
  assert.equal(error.ctmSessionId, 'sess-a');
  assert.equal(error.ticket_id, w.ticketId);
  assert.equal(error.bound_ctm_session_id, 'sess-b');
  assert.match(error.message, /is now bound to another session \(sess-b\)/);
  assert.match(error.message, new RegExp(`memda_program_adopt \\{ ticket_id: "${w.ticketId}", ctm_session_id: "sess-a"`));
  // The refusal is a refusal: nothing was appended and the lane clock did not move.
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_reports WHERE ctm_session_id = ?').get('sess-a').n, 1);
  assert.equal(laneRow(w.db, w.ticketId).updated_at, AT);
});

test('every other ticketless TL keeps today\'s `not_a_program_session`', async () => {
  // A session with no member row at all.
  const stranger = openWorld();
  assert.equal(await throwCode(() => recordReport({ ctmSessionId: 'sess-nobody', state: 'progress' }, stranger.deps)),
    'not_a_program_session');
  // A ticketless TL that never reported — it has no lane to name.
  const quiet = openWorld();
  quiet.store.mutate('programMemberUpsert', { ctmSessionId: 'sess-quiet', programId: quiet.programId, role: 'tl', ticketId: null, joinedAt: AT });
  assert.equal(await throwCode(() => recordReport({ ctmSessionId: 'sess-quiet', state: 'progress' }, quiet.deps)),
    'not_a_program_session');
  // A ticketless TL whose newest report names a lane that has ENDED.
  const ended = orphanWorld();
  ended.store.mutate('programLaneUpdate', {
    ticketId: ended.ticketId, endedJson: JSON.stringify({ at: AT, by: 'tl', outcome: 'dropped' }), updatedAt: AT,
  });
  assert.equal(await throwCode(() => recordReport({ ctmSessionId: 'sess-a', state: 'progress' }, ended.deps)),
    'not_a_program_session');
  // ...and a lane still bound to the reporting session is not a rebind either.
  const theirs = orphanWorld({ bound: 'sess-a' });
  assert.equal(await throwCode(() => recordReport({ ctmSessionId: 'sess-a', state: 'progress' }, theirs.deps)),
    'not_a_program_session');
});

test('an unknown report state is refused `invalid_state` before anything is read', async () => {
  const w = openWorld();
  assert.equal(await throwCode(() => recordReport({ ctmSessionId: 'nobody', state: 'exploding' }, w.deps)), 'invalid_state');
  assert.equal(await throwCode(() => recordReport({ ctmSessionId: w.ctmSessionId, state: '' }, w.deps)), 'invalid_state');
});

test('`waiting` without a usable waiting_on is refused `waiting_on_required` and writes nothing', async () => {
  const w = openWorld();
  for (const waitingOn of [undefined, null, {}, { kind: 'vibes' }]) {
    assert.equal(
      await throwCode(() => recordReport({ ctmSessionId: w.ctmSessionId, state: 'waiting', waiting_on: waitingOn }, w.deps)),
      'waiting_on_required',
      `waiting_on ${JSON.stringify(waitingOn)} is refused`,
    );
  }
  // `owner` keeps its shape in the
  // vocabulary (persisted rows still read) but a NEW owner wait from a TL has its OWN refusal, which
  // names the EM shape to use instead. The full case lives in tests/program-questions.test.js.
  assert.equal(
    await throwCode(() => recordReport({ ctmSessionId: w.ctmSessionId, state: 'waiting', waiting_on: { kind: 'owner' } }, w.deps)),
    'owner_wait_refused',
  );
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n, 0);
  assert.equal(laneRow(w.db, w.ticketId).waiting_on_json, null);
});

//
// The common case is one field the TL already sends: a report that names `landing_job_id` HAS named a
// checkable dependency, and a refusal now says what a formable wait looks like.

test('WAITING_ON_SHAPES publishes exactly the WAITING_ON_KINDS vocabulary', () => {
  assert.deepEqual(Object.keys(WAITING_ON_SHAPES).sort(), [...WAITING_ON_KINDS].sort(),
    'a new kind cannot ship without its required-field shape');
  for (const [kind, fields] of Object.entries(WAITING_ON_SHAPES)) {
    assert.ok(Array.isArray(fields) && fields.length > 0, `${kind} names at least one required field`);
  }
  assert.ok(Object.isFrozen(WAITING_ON_SHAPES), 'the published shape table is frozen');
  assert.deepEqual(WAITING_ON_SHAPES.timer, ['until']);
  assert.deepEqual(WAITING_ON_SHAPES.external, ['url', 'check']);
});

test('`waiting` with only landing_job_id infers the dependency and stores it', async () => {
  const w = openWorld();
  const result = await recordReport({
    ctmSessionId: w.ctmSessionId, state: 'waiting', summary: 'submitted the lane', landing_job_id: 'J',
  }, w.deps);

  assert.deepEqual(JSON.parse(laneRow(w.db, w.ticketId).waiting_on_json), { kind: 'landing_job', id: 'J' });
  assert.deepEqual(result.stage, { stage: 'waiting', waiting_on: { kind: 'landing_job', id: 'J' } });
  assert.equal(w.db.prepare('SELECT landing_job_id FROM program_reports WHERE id = ?').get(result.report_id).landing_job_id, 'J');

  // An EXPLICIT waiting_on still wins: the inference fills a gap, it never overrides what was sent.
  // (The corpus of valid waits a TL may name is `em` + its own dependencies, so the
  // explicit wait here is the EM/question pair.)
  const explicit = await recordReport({
    ctmSessionId: w.ctmSessionId, state: 'waiting', summary: 'answered', landing_job_id: 'J',
    waiting_on: { kind: 'em', question_id: 'q_0123456789abcdef' },
  }, w.deps);
  assert.deepEqual(explicit.stage, { stage: 'waiting', waiting_on: { kind: 'em', question_id: 'q_0123456789abcdef' } });
});

test('a `waiting` report with neither field refuses `waiting_on_required` and names the accepted shapes', async () => {
  const w = openWorld();
  let error = null;
  try {
    await recordReport({ ctmSessionId: w.ctmSessionId, state: 'waiting', summary: 'hmm' }, w.deps);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ProgramError, `expected a ProgramError, got ${error && error.name}: ${error && error.message}`);
  assert.equal(error.code, 'waiting_on_required');
  assert.equal(error.ticket_id, w.ticketId);
  // ProgramError flattens its extra details onto the error itself (lib/program/staffing.js:49).
  assert.deepEqual(error.accepted, WAITING_ON_SHAPES, 'the refusal states every accepted shape');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n, 0, 'the refusal writes nothing');
});

// --- the write -----------------------------------------------------------------------------------

test('a progress report appends a row, moves updated_at, clears waiting_on, and returns the stage', async () => {
  const w = openWorld();
  const result = await recordReport({ ctmSessionId: w.ctmSessionId, state: 'progress', summary: 'working on it' }, w.deps);

  assert.equal(result.ticket_id, w.ticketId);
  assert.equal(result.report_id, 1);
  assert.deepEqual(result.stage, { stage: 'working' }, 'a progress report on a placed lane is working');

  const rows = w.db.prepare('SELECT * FROM program_reports WHERE ticket_id = ?').all(w.ticketId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'progress');
  assert.equal(rows[0].summary, 'working on it');
  assert.equal(rows[0].ctm_session_id, w.ctmSessionId);
  assert.equal(rows[0].at, AT);

  const lane = laneRow(w.db, w.ticketId);
  assert.equal(lane.updated_at, AT);
  assert.equal(lane.waiting_on_json, null);
  assert.equal(lane.ended_json, null);
});

test('a waiting report stores its dependency on the lane and reports the `waiting` stage', async () => {
  const w = openWorld();
  // The wait a TL may name is on its EM — an owner wait is refused (see above).
  const waitingOn = { kind: 'em', question_id: 'q_0123456789abcdef' };
  const result = await recordReport({ ctmSessionId: w.ctmSessionId, state: 'waiting', summary: 'need a call', waiting_on: waitingOn }, w.deps);

  assert.deepEqual(result.stage, { stage: 'waiting', waiting_on: waitingOn });
  assert.deepEqual(JSON.parse(laneRow(w.db, w.ticketId).waiting_on_json), waitingOn);

  const cleared = await recordReport({ ctmSessionId: w.ctmSessionId, state: 'progress', summary: 'unblocked' }, w.deps);
  assert.deepEqual(cleared.stage, { stage: 'working' });
  assert.equal(laneRow(w.db, w.ticketId).waiting_on_json, null, 'a later non-waiting report clears the stored wait');
});

test('a question makes the stage person/answer and a ready report makes it person/review', async () => {
  const w = openWorld();
  // With TL decisions ON, a question carries its default and only a BLOCKING one holds
  // the lane — so this case files the blocking reason, and the non-blocking case is covered in
  // tests/program-questions.test.js.
  const asked = await recordReport({
    ctmSessionId: w.ctmSessionId, state: 'progress', summary: 'stuck', question: 'Which repo?',
    default: 'the current one', blocking: true, blocking_reason: 'irreversible',
  }, w.deps);
  assert.deepEqual(asked.stage, { stage: 'person', action: 'answer' });
  assert.equal(w.db.prepare('SELECT question FROM program_reports WHERE id = ?').get(asked.report_id).question, 'Which repo?');

  const ready = await recordReport({ ctmSessionId: w.ctmSessionId, state: 'ready', summary: 'done' }, w.deps);
  assert.deepEqual(ready.stage, { stage: 'person', action: 'review' }, 'the newest report wins — no question on it');
});

test('a dropped report ends the lane with {by:tl, outcome:dropped} and later reports are refused', async () => {
  const w = openWorld();
  const result = await recordReport({ ctmSessionId: w.ctmSessionId, state: 'dropped', summary: 'abandoning this lane' }, w.deps);

  assert.deepEqual(result.stage, { stage: 'ended' });
  const lane = laneRow(w.db, w.ticketId);
  assert.deepEqual(JSON.parse(lane.ended_json), { at: AT, by: 'tl', outcome: 'dropped' });
  assert.equal(lane.updated_at, AT);
  assert.equal(w.db.prepare('SELECT state FROM program_reports WHERE id = ?').get(result.report_id).state, 'dropped');

  assert.equal(await throwCode(() => recordReport({ ctmSessionId: w.ctmSessionId, state: 'progress' }, w.deps)), 'lane_ended');
});

test('the summary cap is a cap: 2,000 stored characters including the marker', async () => {
  const w = openWorld();
  const long = 'x'.repeat(3000);
  const result = await recordReport({ ctmSessionId: w.ctmSessionId, state: 'progress', summary: long }, w.deps);
  const stored = w.db.prepare('SELECT summary FROM program_reports WHERE id = ?').get(result.report_id).summary;

  assert.equal(stored.length, SUMMARY_MAX);
  assert.ok(stored.endsWith(TRUNCATION_MARKER));
  assert.equal(stored.slice(0, SUMMARY_MAX - TRUNCATION_MARKER.length), 'x'.repeat(SUMMARY_MAX - TRUNCATION_MARKER.length));

  assert.equal(clampSummary('y'.repeat(SUMMARY_MAX)).length, SUMMARY_MAX, 'exactly at the cap is untouched');
  assert.equal(clampSummary('y'.repeat(SUMMARY_MAX)), 'y'.repeat(SUMMARY_MAX));
  assert.equal(clampSummary(null), '');
});

test('the returned stage reflects the write, not the state before it', async () => {
  const w = openWorld();
  const blocked = await recordReport({ ctmSessionId: w.ctmSessionId, state: 'blocked', summary: 'CI is red' }, w.deps);
  assert.deepEqual(blocked.stage, { stage: 'person', action: 'blocked' });

  const withOwner = await recordReport({ ctmSessionId: w.ctmSessionId, state: 'progress', summary: 'owner replied, retrying' }, w.deps);
  assert.deepEqual(withOwner.stage, { stage: 'working' }, 'the newest report is progress, so the blocked stage is gone');
});

test('the landing_job_id rides along on the report row', async () => {
  const w = openWorld();
  const result = await recordReport({
    ctmSessionId: w.ctmSessionId, state: 'waiting', summary: 'submitted',
    waiting_on: { kind: 'landing_job', id: 'job_42' }, landing_job_id: 'job_42',
  }, w.deps);
  assert.equal(w.db.prepare('SELECT landing_job_id FROM program_reports WHERE id = ?').get(result.report_id).landing_job_id, 'job_42');
  assert.deepEqual(result.stage, { stage: 'waiting', waiting_on: { kind: 'landing_job', id: 'job_42' } });
});

// --- The READY push target
//
// The report row's push payload column (`program_reports.push_json`) is added by
// lib/migrations/v64-program-store.js#ENSURE_ONLY_COLUMNS in production; this unit file owns its own
// in-memory handle, so it stands the column up itself — guarded, so the tests keep working once the
// migration ships, and so the "column absent" case is exercised separately below.

function ensurePushColumn(db) {
  const cols = db.prepare('PRAGMA table_info(program_reports)').all();
  if (!cols.some((col) => col.name === PUSH_COLUMN)) {
    db.exec(`ALTER TABLE program_reports ADD COLUMN ${PUSH_COLUMN} TEXT`);
  }
}

function insertReadyReport(db, { ticketId, ctmSessionId, at, push, state = 'ready' }) {
  const info = db.prepare(`INSERT INTO program_reports
      (ticket_id, ctm_session_id, state, summary, question, waiting_on_json, landing_job_id, at, ${PUSH_COLUMN})
      VALUES (?, ?, ?, '', NULL, NULL, NULL, ?, ?)`).run(
    ticketId, ctmSessionId, state, at, push === undefined || push === null ? null : JSON.stringify(push),
  );
  return Number(info.lastInsertRowid);
}

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const REMOTE = 'git@github.com:o/r.git';

test('a ready report carries its push target and the store write forwards it', async () => {
  const w = openWorld();
  const seen = [];
  const deps = { ...w.deps, mutate: async (op, args) => { seen.push([op, args]); return w.mutate(op, args); } };
  const result = await recordReport({
    ctmSessionId: w.ctmSessionId, state: 'ready', summary: 'ready to push',
    push: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA_A },
  }, deps);

  const append = seen.find(([op]) => op === 'programReportAppend');
  assert.ok(append, 'the report went through programReportAppend');
  assert.deepEqual(JSON.parse(append[1].pushJson), { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA_A });

  // Round-trip through the reader over a handle that has the migration's column (checked while the
  // ready report is still the lane's LATEST — a later report would supersede it, which a later case covers).
  ensurePushColumn(w.db);
  w.db.prepare(`UPDATE program_reports SET ${PUSH_COLUMN} = ? WHERE id = ?`).run(append[1].pushJson, result.report_id);
  assert.deepEqual(listReadyPushTargets(w.db, w.programId, {}), [{
    report_id: result.report_id, lane_session_id: w.ctmSessionId, ticket_id: w.ticketId,
    remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA_A, created_at: AT,
  }]);

  // A report that carries no push forwards none (never a stale target).
  await recordReport({ ctmSessionId: w.ctmSessionId, state: 'progress', summary: 'more' }, deps);
  const append2 = seen.filter(([op]) => op === 'programReportAppend')[1];
  assert.equal(append2[1].pushJson, null);
});

test('only the LATEST report per lane counts, and `before` / `laneSessionId` filter it', async () => {
  const w = openWorld();
  ensurePushColumn(w.db);
  const ticket2 = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-two', title: 'Lane Two', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: 'sess-tl2', createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  w.store.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl2', programId: w.programId, role: 'tl', ticketId: ticket2, joinedAt: '2026-11-05T00:00:00.000Z',
  });

  insertReadyReport(w.db, { ticketId: w.ticketId, ctmSessionId: w.ctmSessionId, at: '2026-11-05T01:00:00.000Z', push: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA_A } });
  const superseding = insertReadyReport(w.db, { ticketId: w.ticketId, ctmSessionId: w.ctmSessionId, at: '2026-11-05T03:00:00.000Z', push: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA_B } });
  const second = insertReadyReport(w.db, { ticketId: ticket2, ctmSessionId: 'sess-tl2', at: '2026-11-05T02:00:00.000Z', push: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA_C } });

  const all = listReadyPushTargets(w.db, w.programId, {});
  assert.deepEqual(all.map((t) => [t.lane_session_id, t.sha]), [['sess-tl', SHA_B], ['sess-tl2', SHA_C]],
    'the lane\'s latest report supersedes its earlier READY one — SHA_A is gone');
  assert.equal(all[0].report_id, superseding);

  // `before` excludes a lane whose latest READY report came after the owner spoke.
  const before = listReadyPushTargets(w.db, w.programId, { before: '2026-11-05T02:30:00.000Z' });
  assert.deepEqual(before.map((t) => t.sha), [SHA_C], 'the superseding report is later than `before`, so that lane is not bound at all');

  assert.deepEqual(listReadyPushTargets(w.db, w.programId, { laneSessionId: 'sess-tl' }).map((t) => [t.report_id, t.sha]),
    [[superseding, SHA_B]]);

  // A later NON-ready report from a lane supersedes too (the lane no longer stands behind it).
  insertReadyReport(w.db, { ticketId: ticket2, ctmSessionId: 'sess-tl2', at: '2026-11-05T04:00:00.000Z', state: 'progress', push: null });
  assert.deepEqual(listReadyPushTargets(w.db, w.programId, {}).map((t) => t.sha), [SHA_B]);
  assert.equal(second, 3);
});

test('a push target is refused unless the report is `ready`, and force/invalid targets are refused', async () => {
  const w = openWorld();
  assert.equal(await throwCode(() => recordReport({
    ctmSessionId: w.ctmSessionId, state: 'progress', push: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA_A },
  }, w.deps)), 'push_requires_ready');
  assert.equal(await throwCode(() => recordReport({
    ctmSessionId: w.ctmSessionId, state: 'ready', push: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA_A, force: true },
  }, w.deps)), 'not_grantable');
  assert.equal(await throwCode(() => recordReport({
    ctmSessionId: w.ctmSessionId, state: 'ready', push: { remote_url: REMOTE, ref: '+refs/heads/main', sha: SHA_A },
  }, w.deps)), 'not_grantable', 'the `+ref` force syntax is refused like the flag');
  assert.equal(await throwCode(() => recordReport({
    ctmSessionId: w.ctmSessionId, state: 'ready', push: { remote_url: REMOTE, ref: 'refs/heads/main', sha: 'not-a-sha' },
  }, w.deps)), 'target_invalid');
  assert.equal(await throwCode(() => recordReport({
    ctmSessionId: w.ctmSessionId, state: 'ready', push: { remote_url: '', ref: 'refs/heads/main', sha: SHA_A },
  }, w.deps)), 'target_invalid');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n, 0, 'a refused target writes nothing at all');
  assert.equal(laneRow(w.db, w.ticketId).updated_at, '2026-11-05T00:00:00.000Z', 'the lane clock did not move either');
});

test('fail-closed: a missing push column, a corrupt value and an unvalidatable row all answer []', async () => {
  const w = openWorld();
  // No ensurePushColumn(): the production migration may not have run, and `SELECT r.*` must then still
  // answer "no READY targets" rather than throwing.
  await recordReport({ ctmSessionId: w.ctmSessionId, state: 'ready', summary: 'ready' }, w.deps);
  assert.deepEqual(listReadyPushTargets(w.db, w.programId, {}), []);

  ensurePushColumn(w.db);
  w.db.exec(`UPDATE program_reports SET ${PUSH_COLUMN} = '{not json'`);
  assert.deepEqual(listReadyPushTargets(w.db, w.programId, {}), [], 'corrupt JSON is not a push target');

  w.db.exec(`UPDATE program_reports SET ${PUSH_COLUMN} = '{"remote_url":"","ref":"","sha":""}'`);
  assert.deepEqual(listReadyPushTargets(w.db, w.programId, {}), [], 'a stored target that no longer validates never counts');

  assert.deepEqual(listReadyPushTargets(w.db, 'no-such-program', {}), []);
  assert.deepEqual(listReadyPushTargets(null, w.programId, {}), []);
});

test('parsePushTarget is null for no push, and refuses a push on a non-ready state', () => {
  assert.equal(parsePushTarget('ready', undefined), null);
  assert.equal(parsePushTarget('progress', null), null);
  assert.throws(() => parsePushTarget('progress', { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA_A }),
    (error) => error.code === 'push_requires_ready');
});

// --- The question contract ---------

test('`parseQuestionContract` is a table', () => {
  assert.throws(() => parseQuestionContract({ question: 'q?' }), (error) => error.code === 'question_default_required');
  // The default is checked FIRST (it is the whole proposal), so the reason is exercised with one.
  assert.throws(() => parseQuestionContract({ question: 'q?', default: 'd', blocking: true }),
    (error) => error.code === 'blocking_reason_invalid');
  assert.throws(() => parseQuestionContract({ question: 'q?', blocking: true }),
    (error) => error.code === 'question_default_required');
  assert.throws(() => parseQuestionContract({ question: 'q?', default: 'd', blocking: true, blocking_reason: 'mixed' }),
    (error) => error.code === 'blocking_reason_invalid');
  assert.throws(() => parseQuestionContract({ question: 'please publish this', default: 'wait' }),
    (error) => error.code === 'owner_tier_must_block');
  assert.deepEqual(parseQuestionContract({ question: 'q?', default: 'd' }),
    { question: 'q?', defaultChoice: 'd', blocking: false, blockingReason: null });
  assert.deepEqual(parseQuestionContract({ question: 'q?', default: 'd', blocking: true, blocking_reason: 'irreversible' }),
    { question: 'q?', defaultChoice: 'd', blocking: true, blockingReason: 'irreversible' });
  // owner-tier IS allowed when it is spelled as what it is.
  assert.equal(parseQuestionContract({ question: 'shall I git push?', default: 'wait', blocking: true, blocking_reason: 'owner_tier' }).blockingReason, 'owner_tier');
  // no question at all is a plain report — and a stray `blocking:true` with no valid reason is still
  // refused (the flag is never a way to smuggle a reasonless block past the validator).
  assert.deepEqual(parseQuestionContract({}), { question: null, defaultChoice: null, blocking: false, blockingReason: null });
  assert.throws(() => parseQuestionContract({ blocking: true }), (error) => error.code === 'blocking_reason_invalid');
});

test('`parseDecision` keeps a bounded {choice, why} and refuses a decision with no choice', () => {
  assert.equal(parseDecision(undefined), null);
  assert.deepEqual(parseDecision({ choice: 'keep it', why: 'measured' }), { choice: 'keep it', why: 'measured' });
  assert.deepEqual(parseDecision({ choice: 'keep it' }), { choice: 'keep it', why: '' });
  assert.throws(() => parseDecision({ why: 'because' }), (error) => error.code === 'invalid_decision');
  assert.equal(parseDecision({ choice: 'x'.repeat(600) }).choice.length, 500);
  assert.equal(parseDecision({ choice: 'x', why: 'y'.repeat(2000) }).why.length, 1000);
});

test('`questionDueAt` is asked_at + 600_000 ms', () => {
  assert.equal(questionDueAt('2026-11-12T02:00:00.000Z'), '2026-11-12T02:10:00.000Z');
  assert.equal(LANE_QUESTION_EM_MS, 600_000);
});

test('OWNER_TIER_RE is the expression — it catches push/publish/restart and nothing else', () => {
  for (const text of ['shall I git push?', 'can I push to origin', 'time to publish 1.2.3', 'npm publish now?', 'do I restart the primary?', 'restart ctm?']) {
    assert.equal(OWNER_TIER_RE.test(text), true, text);
  }
  for (const text of ['which fixture should I use?', 'the pushed build is green', 'who owns this test?']) {
    assert.equal(OWNER_TIER_RE.test(text), false, text);
  }
});

// ==================================================================================================
// The question ledger, the EM answer tool and the 10-minute deadline, plus the
// meta-test ("no question outlives its deadline").
//
// (Folded in from the former tests/program-questions.test.js — same file, same real store.)
//
// Tier: unit, and hermetic by construction — one in-memory better-sqlite3 handle driven through the
// REAL store (program tables are ensure-only and never part of the db.js ladder), no port, no child
// process, no file in the tree. The clock is INJECTED (`deps.now`) and advanced by 600_000 ms, so the
// deadline is asserted exactly rather than slept on: the watchdog tick is a pure function of that
// clock, and lib/program/watchdog.js#startLoop's setInterval wrapper is covered by
// tests/program-watchdog.test.js.
//
// `CTM_PROGRAM_TL_DECISIONS` is read at CALL time (lib/program/tl-decisions-flag.js), so the
// flag-off cases set process.env inside the test and restore it in a finally — never at module top
// level (test hygiene).
// ==================================================================================================

describe('question ledger', () => {
  const FLAG = 'CTM_PROGRAM_TL_DECISIONS';
  const T0 = Date.parse('2026-11-12T02:00:00.000Z');
  const ASKED_AT = new Date(T0).toISOString();

  /** Flip the flag for the duration of `fn`, always restoring the process env. */
  async function withFlag(value, fn) {
    const saved = process.env[FLAG];
    if (value === undefined) delete process.env[FLAG];
    else process.env[FLAG] = value;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env[FLAG];
      else process.env[FLAG] = saved;
    }
  }

  /**
   * A program with an EM and `lanes` TL lanes, all on one in-memory core handle. (Named apart from
   * this file's other `openWorld` — the report fixtures above — since both now share one module.)
   * @returns {{db:object, store:object, mutate:Function, programId:string, em:string,
   *   lanes:Array<{ticketId:string, session:string}>, clock:{ms:number}, deps:object, watchdogDeps:Function}}
   */
  function openQuestionWorld({ lanes = 1 } = {}) {
    const db = new Database(':memory:');
    OPEN_DBS.push(db);
    const store = createProgramStore({ getCoreDb: () => db });
    const mutate = (op, args) => store.mutate(op, args);
    const programId = store.mutate('programCreate', {
      slug: 'prog-q', title: 'Program Q', emCtmSessionId: 'sess-em', charterJson: '{}', createdAt: ASKED_AT,
    }).id;
    store.mutate('programMemberUpsert', {
      ctmSessionId: 'sess-em', programId, role: 'em', joinedAt: ASKED_AT,
    });
    const list = [];
    for (let i = 0; i < lanes; i += 1) {
      const session = `sess-tl-${i + 1}`;
      const ticketId = store.mutate('programLaneCreate', {
        programId, slug: `lane-${i + 1}`, title: `Lane ${i + 1}`, laneClass: 'implementation',
        whySession: 'multi_wp', ctmSessionId: session, createdAt: ASKED_AT,
      }).ticket_id;
      store.mutate('programMemberUpsert', {
        ctmSessionId: session, programId, role: 'tl', ticketId, joinedAt: ASKED_AT,
      });
      list.push({ ticketId, session });
    }
    const clock = { ms: T0 };
    const deps = { db, mutate, now: () => new Date(clock.ms) };
    return {
      db, store, mutate, programId, em: 'sess-em', lanes: list, clock, deps,
      /** A real router over the same store/handle/clock — the producers events.js owns. */
      router: () => createEventRouter({ store: mutate, db, now: () => clock.ms }),
      /** A real watchdog over the same store/handle/clock (its tick is a pure function of `clock`). */
      watchdog: (router) => createWatchdog({
        store: mutate, db, router, now: () => clock.ms, lastActivityAt: () => null,
      }),
    };
  }

  function eventsOf(db, kind) {
    return db.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC').all(kind)
      .map((row) => ({ ...row, payload: JSON.parse(String(row.payload_json)) }));
  }

  function questionRows(db) {
    return db.prepare('SELECT * FROM program_questions ORDER BY rowid ASC').all();
  }

  /** One TL question report through the real recorder, returning its result. */
  function ask(world, laneIndex, extra = {}) {
    const lane = world.lanes[laneIndex];
    return recordReport({
      ctmSessionId: lane.session,
      state: 'progress',
      summary: 'working',
      ...extra,
    }, world.deps);
  }

  function watchdogFor(w, alerts) {
    const router = w.router();
    const deps = {
      store: w.mutate, db: w.db, now: () => w.clock.ms,
      router: {
        onWatchdogAlert: async ({ programId, alert }) => { alerts.push({ programId, alert }); return 1; },
        onLaneQuestion: router.onLaneQuestion,
      },
      lastActivityAt: () => null,
    };
    return createWatchdog(deps);
  }

  /** A deterministic PRNG (mulberry32) — the interleavings are random but the run is reproducible. */
  function prng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // --- The ledger row and the one lane.question to the EM -----------------------------------

  test('a question report inserts exactly one row and one lane.question event to the EM', async () => {
    const w = openQuestionWorld();
    const result = await ask(w, 0, { question: 'Which branch?', default: 'stay on main' });
    assert.match(result.question_id, /^q_[0-9a-f]{16}$/, 'the id is `q_` + 16 hex');

    const rows = questionRows(w.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, result.question_id);
    assert.equal(rows[0].state, 'open');
    assert.equal(rows[0].blocking, 0);
    assert.equal(rows[0].default_choice, 'stay on main');
    assert.equal(rows[0].report_id, result.report_id, 'the row names the report that filed it');
    // due_at = asked_at + 600_000 ms.
    assert.equal(Date.parse(rows[0].due_at) - Date.parse(rows[0].asked_at), LANE_QUESTION_EM_MS);
    assert.equal(LANE_QUESTION_EM_MS, 600_000);

    const router = w.router();
    await router.onLaneQuestion({
      programId: w.programId, ticketId: result.ticket_id, questionId: result.question_id,
      question: 'Which branch?', defaultChoice: 'stay on main', blocking: false, blockingReason: null,
    });
    const events = eventsOf(w.db, 'lane.question');
    assert.equal(events.length, 1, 'exactly one lane.question row');
    assert.equal(events[0].target_ctm_session_id, w.em, 'it goes to the program EM');
    assert.equal(events[0].payload.question_id, result.question_id);
    assert.equal(events[0].payload.default, 'stay on main');
    assert.equal(events[0].payload.blocking, false);
    assert.equal(events[0].payload.slug, 'lane-1');
  });

  // --- The refusals --------------------------------------------------------------

  test('a question without a default is refused question_default_required', async () => {
    const w = openQuestionWorld();
    assert.equal(await throwCode(() => ask(w, 0, { question: 'Which branch?' })), 'question_default_required');
    assert.equal(await throwCode(() => ask(w, 0, { question: 'Which branch?', default: '   ' })), 'question_default_required');
    assert.equal(questionRows(w.db).length, 0, 'a refused report writes no ledger row');
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n, 0, 'and no report row');
  });

  test('blocking without a valid reason is refused blocking_reason_invalid', async () => {
    const w = openQuestionWorld();
    const bad = ['', 'because', 'owner', 42];
    for (const reason of bad) {
      assert.equal(
        await throwCode(() => ask(w, 0, { question: 'Is this safe?', default: 'proceed', blocking: true, blocking_reason: reason })),
        'blocking_reason_invalid', `reason ${JSON.stringify(reason)}`,
      );
    }
    for (const reason of BLOCKING_REASONS) {
      if (reason === 'owner_tier') continue; // exercised in the case below
      const result = await ask(w, 0, { question: 'Is this safe?', default: 'proceed', blocking: true, blocking_reason: reason });
      assert.ok(result.question_id);
    }
    assert.equal(questionRows(w.db).filter((row) => row.blocking === 1).length, 3, 'three non-owner reasons were filed');
  });

  test('an owner-tier question that is not blocking owner_tier is refused owner_tier_must_block', async () => {
    const w = openQuestionWorld();
    // The expression, verbatim: git push / push to / publish / npm publish / restart primary|ctm.
    const samples = ['Shall I git push this to origin?', 'Should I publish 1.2.3 now?', 'Do I restart the primary?'];
    for (const question of samples) {
      assert.equal(await throwCode(() => ask(w, 0, { question, default: 'wait' })), 'owner_tier_must_block', question);
      assert.match(question, OWNER_TIER_RE);
    }
    // The same question WITH `owner_tier` is accepted, and is stored blocking.
    const ok = await ask(w, 0, { question: 'Shall I git push this to origin?', default: 'wait', blocking: true, blocking_reason: 'owner_tier' });
    const row = programQuestionGet(w.db, ok.question_id);
    assert.equal(row.blocking, true);
    assert.equal(row.blockingReason, 'owner_tier');
  });

  // --- Stage, decisions, the flag -----------------------------------------------------

  test('a non-blocking question leaves the stage working; a blocking one holds person/answer', async () => {
    const w = openQuestionWorld();
    const soft = await ask(w, 0, { question: 'Which fixture?', default: 'the small one', state: 'progress' });
    assert.deepEqual(soft.stage, { stage: 'working' }, 'the lane keeps working on its default');

    const hard = await ask(w, 0, { question: 'Can I drop the old branch?', default: 'no', blocking: true, blocking_reason: 'irreversible' });
    assert.deepEqual(hard.stage, { stage: 'person', action: 'answer' }, 'a blocking question holds the lane');
  });

  test('a decision report records the decision and wakes nobody', async () => {
    const w = openQuestionWorld();
    const router = w.router();
    const result = await ask(w, 0, { decision: { choice: 'quarantine the flaky test', why: 'evidence in the lane' } });
    assert.deepEqual(result.stage, { stage: 'working' });
    assert.equal(result.question_id, null);
    assert.equal(questionRows(w.db).length, 0, 'a decision is not a question');
    const row = w.db.prepare('SELECT decision_json FROM program_reports ORDER BY id DESC LIMIT 1').get();
    assert.deepEqual(JSON.parse(row.decision_json), { choice: 'quarantine the flaky test', why: 'evidence in the lane' });
    // The producer is never reached for a decision (the route only calls it with a question_id), and the
    // stage did not change, so onReport enqueues nothing either.
    assert.deepEqual(await router.onReport({ programId: w.programId, ticketId: result.ticket_id, before: { stage: 'working' }, after: result.stage, report: {} }), []);
    assert.equal(eventsOf(w.db, 'lane.question').length + eventsOf(w.db, 'lane.stage').length, 0);
  });

  test('with CTM_PROGRAM_TL_DECISIONS=0 a question behaves exactly as before', async () => {
    await withFlag('0', async () => {
      const w = openQuestionWorld();
      const result = await ask(w, 0, { question: 'Which branch?', state: 'progress' });
      assert.deepEqual(result.stage, { stage: 'person', action: 'answer' }, 'question ⇒ person/answer');
      assert.equal(result.question_id, null, 'no ledger id is returned');

      // ...and none of the new refusals fire.
      assert.ok((await ask(w, 0, { question: 'Is this safe?', state: 'progress' })).report_id !== undefined, 'no default needed');
      assert.ok((await ask(w, 0, { question: 'Shall I git push?', state: 'progress' })).report_id !== undefined, 'owner-tier needs no reason');
      assert.ok((await ask(w, 0, { state: 'waiting', waiting_on: { kind: 'owner', question: 'ok?' } })).report_id !== undefined, 'owner waits are allowed');
      // The SCHEMA is unconditional (lib/migrations/v68-program-questions.js ensures it on the store's
      // first use); only the WRITES and the routing are flag-gated. A flag-off world must therefore
      // still SEE the table — it is simply never written to.
      assert.ok(w.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='program_questions'").get(),
        'flag off ⇒ the ledger table still EXISTS (schema is unconditional)');
      assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_questions').get().n, 0,
        'flag off ⇒ no ledger row is ever written');
    });
  });

  // --- The owner wait is refused, the em wait is accepted (the report half) --------------

  test('a TL waiting on the owner is refused owner_wait_refused; kind em is accepted', async () => {
    const w = openQuestionWorld();
    assert.equal(
      await throwCode(() => ask(w, 0, { state: 'waiting', waiting_on: { kind: 'owner', question: 'may I?' } })),
      'owner_wait_refused',
    );
    const filed = await ask(w, 0, { question: 'Which branch?', default: 'main' });
    const waiting = await ask(w, 0, { state: 'waiting', waiting_on: { kind: 'em', question_id: filed.question_id } });
    assert.deepEqual(waiting.stage, { stage: 'waiting', waiting_on: { kind: 'em', question_id: filed.question_id } });
    assert.equal(await throwCode(() => ask(w, 0, { state: 'waiting', waiting_on: { kind: 'em' } })), 'waiting_on_required');
  });

  // --- The EM answer tool -------------------------------------------------------------------

  test('the EM answer settles the rows and delivers ONE lane message per ticket', async () => {
    const w = openQuestionWorld({ lanes: 2 });
    const q1 = await ask(w, 0, { question: 'branch?', default: 'main' });
    const q2 = await ask(w, 0, { question: 'and the fixture?', default: 'small' });
    const q3 = await ask(w, 1, { question: 'other lane?', default: 'yes' });
    await w.db.prepare('DELETE FROM program_events').run(); // clear report-time rows; only the answer matters
    const out = await laneAnswer({
      callerSessionId: w.em, questionIds: [q1.question_id, q2.question_id, q3.question_id], answer: 'main, small, yes', overridesDefault: true,
    }, { db: w.db, mutate: w.mutate, now: () => new Date(w.clock.ms) });

    assert.deepEqual(out.answered.sort(), [q1.question_id, q2.question_id, q3.question_id].sort());
    assert.equal(out.tickets.length, 2, 'one message per DISTINCT ticket');
    const messages = eventsOf(w.db, 'lane.message');
    assert.equal(messages.length, 2);
    const lane1 = messages.find((event) => event.target_ctm_session_id === w.lanes[0].session);
    assert.match(lane1.payload.text, new RegExp(`\\[EM answer to ${q1.question_id}, ${q2.question_id}\\] main, small, yes`));
    for (const id of [q1.question_id, q2.question_id, q3.question_id]) {
      const row = programQuestionGet(w.db, id);
      assert.equal(row.state, 'answered');
      assert.equal(row.answer, 'main, small, yes');
      assert.equal(row.decidedBy, 'em');
      assert.equal(row.overridesDefault, true);
    }
  });

  test('not_em, question_not_open and question_not_in_program are the three refusals', async () => {
    const w = openQuestionWorld();
    const filed = await ask(w, 0, { question: 'branch?', default: 'main' });
    const deps = { db: w.db, mutate: w.mutate, now: () => new Date(w.clock.ms) };

    // a TL of the same program is not the EM
    assert.equal(await throwCode(() => laneAnswer({ callerSessionId: w.lanes[0].session, questionIds: [filed.question_id], answer: 'x' }, deps)), 'not_em');
    // another program's EM is not THIS program's EM
    w.mutate('programCreate', { id: 'prg-other', title: 'Other', emCtmSessionId: 'sess-em-2', charterJson: '{}', createdAt: ASKED_AT });
    w.mutate('programMemberUpsert', { ctmSessionId: 'sess-em-2', programId: 'prg-other', role: 'em', joinedAt: ASKED_AT });
    assert.equal(await throwCode(() => laneAnswer({ callerSessionId: 'sess-em-2', questionIds: [filed.question_id], answer: 'x' }, deps)), 'not_em');
    // an unknown id
    assert.equal(await throwCode(() => laneAnswer({ callerSessionId: w.em, questionIds: ['q_0000000000000000'], answer: 'x' }, deps)), 'question_not_in_program');
    // an already-settled row
    await laneAnswer({ callerSessionId: w.em, questionIds: [filed.question_id], answer: 'main' }, deps);
    assert.equal(await throwCode(() => laneAnswer({ callerSessionId: w.em, questionIds: [filed.question_id], answer: 'again' }, deps)), 'question_not_open');
    // and an empty answer / empty id set is a plain invalid_request
    assert.equal(await throwCode(() => laneAnswer({ callerSessionId: w.em, questionIds: [], answer: 'x' }, deps)), 'invalid_request');
  });

  // --- The 10-minute deadline, on the watchdog tick ---------------------------------------

  test('a non-blocking row 10 minutes old is defaulted within one tick, and the lane is told', async () => {
    const w = openQuestionWorld();
    const alerts = [];
    const filed = await ask(w, 0, { question: 'Which fixture?', default: 'the small one' });
    w.clock.ms = T0 + LANE_QUESTION_EM_MS; // exactly due

    const watchdog = watchdogFor(w, alerts);
    await watchdog.tickOnce();

    const row = programQuestionGet(w.db, filed.question_id);
    assert.equal(row.state, 'defaulted');
    assert.equal(row.decidedBy, 'default');
    assert.equal(alerts.length, 0, 'a defaulted question is not an escalation');

    const messages = eventsOf(w.db, 'lane.message').filter((event) => event.target_ctm_session_id === w.lanes[0].session);
    assert.equal(messages.length, 1, 'exactly one delivery');
    assert.equal(messages[0].payload.text, 'No EM answer in 10 min — your default stands: the small one');

    // Idempotent: a second tick delivers nothing more.
    await watchdog.tickOnce();
    assert.equal(eventsOf(w.db, 'lane.message').length, 1);
  });

  test('a blocking row 10 minutes old is escalated with an owner attention row and an EM line', async () => {
    const w = openQuestionWorld();
    const alerts = [];
    const filed = await ask(w, 0, { question: 'Can I drop the old branch?', default: 'no', blocking: true, blocking_reason: 'irreversible' });
    w.clock.ms = T0 + LANE_QUESTION_EM_MS + 1;

    const watchdog = watchdogFor(w, alerts);
    await watchdog.tickOnce();

    const row = programQuestionGet(w.db, filed.question_id);
    assert.equal(row.state, 'escalated');
    assert.equal(row.decidedBy, null, 'nobody decided — the deadline did');

    const attention = eventsOf(w.db, 'attention');
    assert.equal(attention.length, 1, 'one owner-visible attention row');
    assert.match(attention[0].payload.detail, /lane lane-1 question unanswered by EM: Can I drop the old branch\?/);
    assert.match(attention[0].payload.next_step, new RegExp(`memda_program_lane_answer ${filed.question_id}`));
    assert.equal(eventsOf(w.db, 'lane.message').length, 0, 'a blocking question is NOT defaulted onto the lane');
    assert.equal(alerts.length, 1, 'the EM gets its own info line');
    assert.equal(alerts[0].alert.type, 'lane_question_escalated');
  });

  // --- The board and the withdrawal -------------------------------------------------------

  test('the board carries open_questions and the last three recent_decisions', async () => {
    const w = openQuestionWorld();
    await ask(w, 0, { decision: { choice: 'one', why: '' } });
    await ask(w, 0, { decision: { choice: 'two', why: '' } });
    await ask(w, 0, { decision: { choice: 'three', why: '' } });
    await ask(w, 0, { decision: { choice: 'four', why: '' } });
    const open = await ask(w, 0, { question: 'Which fixture?', default: 'small' });
    w.clock.ms = T0 + 30_000;
    const board = buildBoard(w.db, w.programId, { now: () => w.clock.ms });
    const lane = board.lanes.find((entry) => entry.ticket_id === w.lanes[0].ticketId);
    assert.deepEqual(lane.recent_decisions.map((decision) => decision.choice), ['four', 'three', 'two'], 'newest three, newest first');
    assert.deepEqual(lane.open_questions, [{
      id: open.question_id, question: 'Which fixture?', default: 'small', blocking: false, age_s: 30,
    }]);
  });

  test('withdraw_question_ids settles the lane\'s own rows withdrawn (and nobody else\'s)', async () => {
    const w = openQuestionWorld({ lanes: 2 });
    const mine = await ask(w, 0, { question: 'mine?', default: 'yes' });
    const other = await ask(w, 1, { question: 'theirs?', default: 'no' });

    await ask(w, 0, { summary: 'withdrawing', withdraw_question_ids: [mine.question_id, other.question_id] });
    assert.equal(programQuestionGet(w.db, mine.question_id).state, 'withdrawn');
    assert.equal(programQuestionGet(w.db, other.question_id).state, 'open', 'another lane\'s question is untouched');
  });

  // --- The meta-test ------------------------------------------------------------------------------

  test('meta: 200 questions across 20 lanes settle exactly once, and no owner-tier question is ever defaulted', async () => {
    const random = prng(20261112);
    const w = openQuestionWorld({ lanes: 20 });
    const alerts = [];
    const filed = [];
    const ownerTier = [];

    // 200 questions, asked over 20 simulated minutes, ~10% of them owner-tier blocking.
    for (let i = 0; i < 200; i += 1) {
      const laneIndex = i % 20;
      w.clock.ms = T0 + i * 60_000;
      const owner = random() < 0.1;
      const blocking = owner || random() < 0.15;
      const extra = {
        question: owner ? `Should I git push attempt ${i}?` : `Question ${i}?`,
        default: `default ${i}`,
        blocking,
        blocking_reason: blocking ? (owner ? 'owner_tier' : 'irreversible') : undefined,
      };
      const result = await ask(w, laneIndex, extra);
      filed.push({ i, laneIndex, id: result.question_id, blocking, owner });
      if (owner) ownerTier.push(result.question_id);
    }

    // Random interleavings: ~30 % answered by the EM, ~10 % withdrawn, the rest left to the deadline.
    const answered = [];
    const withdrawn = [];
    for (const entry of filed) {
      const roll = random();
      if (roll < 0.3) {
        await laneAnswer({ callerSessionId: w.em, questionIds: [entry.id], answer: `answer ${entry.i}` }, { db: w.db, mutate: w.mutate });
        answered.push(entry);
      } else if (roll < 0.4) {
        await ask(w, entry.laneIndex, { summary: 'withdrawing', withdraw_question_ids: [entry.id] });
        withdrawn.push(entry);
      }
    }

    // After max(due_at) + one tick: every row is terminal, and every settled row produced exactly one
    // lane delivery.
    const maxDue = Math.max(...questionRows(w.db).map((row) => Date.parse(row.due_at)));
    w.clock.ms = maxDue + 1;
    const watchdog = watchdogFor(w, alerts);
    await watchdog.tickOnce();

    const rows = questionRows(w.db);
    assert.equal(rows.length, 200);
    assert.equal(rows.filter((row) => row.state === 'open').length, 0, 'no row outlives due_at + one tick');
    for (const row of rows) {
      assert.ok(['answered', 'defaulted', 'escalated', 'withdrawn'].includes(row.state), `${row.id} state ${row.state}`);
      if (row.blocking === 1) assert.notEqual(row.state, 'defaulted', 'an owner-tier/blocking question is never defaulted');
    }
    // The counts add up: answered + withdrawn + escalated + defaulted = 200.
    const byState = rows.reduce((acc, row) => ({ ...acc, [row.state]: (acc[row.state] || 0) + 1 }), {});
    assert.equal((byState.answered || 0) + (byState.withdrawn || 0) + (byState.escalated || 0) + (byState.defaulted || 0), 200);
    assert.equal(byState.answered, answered.length);
    assert.equal(byState.withdrawn, withdrawn.length);

    // Exactly one delivery per settled row: an answered/defaulted row is named by its own message text.
    const messages = eventsOf(w.db, 'lane.message').map((event) => event.payload.text);
    for (const entry of filed) {
      const row = programQuestionGet(w.db, entry.id);
      const named = messages.filter((text) => text.includes(entry.id) || text.endsWith(`your default stands: default ${entry.i}`));
      if (row.state === 'answered' || row.state === 'defaulted') {
        assert.equal(named.length, 1, `row ${entry.id} (${row.state}) must have exactly one delivery`);
      } else {
        assert.equal(named.length, 0, `row ${entry.id} (${row.state}) must have no lane delivery`);
      }
    }
    // No owner-tier question is ever defaulted, and each escalated row produced its one attention row.
    for (const id of ownerTier) {
      const row = programQuestionGet(w.db, id);
      assert.notEqual(row.state, 'defaulted');
      if (row.state === 'escalated') {
        assert.equal(eventsOf(w.db, 'attention').filter((event) => event.payload.item === id).length, 1);
      }
    }
  });
});
