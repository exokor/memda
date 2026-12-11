'use strict';

// @test-inputs: ../lib/program/progress-ledger.js ../lib/program/em-owed-wait.js ../lib/program/watchdog-wiring.js ../lib/program/watchdog-wiring-deps.js ../lib/program/events.js ../lib/program/delivery-class.js ../lib/program/report.js ../lib/storage/program-store.js

// A lane waits on something only its EM can clear — the
// `em_owed_wait` ledger reason. Every fixture in this file is SYNTHETIC: invented slugs (`lane-1`,
// `lane-em`, `lane-ext`), invented session ids (`sess-tl-1`, `sess-em`, `sess-w-foreign`) and invented
// report text. No real session, report, question or transcript is used (rul_0123abcd0123abcd).
//
// The 58-minute incident read `needs_em:false` because `em_wait` only fires for
// `waiting_on.kind:'em'` and no other reason ranked an `external` check. This adds `em_owed_wait`: the
// lane's newest report is a `waiting` of kind `external` (nobody in CTM evaluates it) or `worker` (a
// worker the lane does not own) — lib/program/em-owed-wait.js — that has sat at/over EM_OWED_DUE_MS
// (5 min) with nobody addressing it. It is ranked immediately after `em_wait` (the two are mutually
// exclusive by kind). The fact arrives as `em_owed: {wait, addressed}` from
// lib/program/watchdog-wiring-deps.js#laneFactsFor.
//
// This file was split out of tests/program-progress-ledger.test.js (which keeps its own LEDGER_REASONS
// pin and the `em_wait`/`em_wait_answered`/`timer_expired` cases). The fixture helpers below are
// deliberately DUPLICATED from that file rather than exported: a test file that imports another test
// file couples their reach and their caches.
//
// Tier: unit for the pure rows, integration for the two ticks (they run the REAL event router over a
// real in-memory program store). A fake clock and an explicit `env` throughout — no port, no process,
// no wall clock for a decision.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter } = require('../lib/program/events');
const { recordReport } = require('../lib/program/report');
const { createProgressLedgerTick } = require('../lib/program/watchdog-wiring');
const { ledgerRowFor, LEDGER_REASONS } = require('../lib/program/progress-ledger');
const { verdictFor, keyFor } = require('../lib/program/delivery-class');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-16T12:00:00.000Z');
const MIN = 60_000;

const iso = (ms) => new Date(ms).toISOString();

// --- fixtures (duplicated from tests/program-progress-ledger.test.js on purpose) -------------------

/** A program with `laneCount` open lanes, every row written through the real store. */
function world({ laneCount = 1, emSessionId = EM, laneClass = 'implementation' } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'prog-one', emCtmSessionId: emSessionId, charterJson: '{"goal_md":"go"}',
    createdAt: iso(T0),
  }).id;
  const tickets = [];
  for (let index = 0; index < laneCount; index += 1) {
    const slug = `lane-${index + 1}`;
    const sessionId = `sess-tl-${index + 1}`;
    const ticketId = mutate('programLaneCreate', {
      programId, slug, title: slug, laneClass, whySession: 'multi_wp',
      scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: sessionId, createdAt: iso(T0),
    }).ticket_id;
    mutate('programMemberUpsert', { ctmSessionId: sessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
    tickets.push({ ticketId, sessionId, slug });
  }
  return { db, store, mutate, programId, tickets };
}

/** The REAL router. */
function makeRouter(w, { t = T0, env = {}, clock = null } = {}) {
  const c = clock || { t };
  const router = createEventRouter({
    store: w.mutate, db: w.db, now: () => c.t, sessionAlive: () => true, isIdle: () => true,
    env, submit: async () => ({ ok: true }),
  });
  return { router, clock: c };
}

function tickFor(w, { clock, router, env = {} }) {
  return createProgressLedgerTick({ db: () => w.db, router, now: () => clock.t, env });
}

/** One report through the real door (the report row is what the ledger reads). */
function report(w, lane, { at, state = 'progress', summary = 'working', waitingOn = null }) {
  return recordReport(
    { ctmSessionId: lane.sessionId, state, summary, waiting_on: waitingOn, question: null },
    { db: w.db, mutate: w.mutate, now: () => new Date(at) },
  );
}

function ledgerRows(w) {
  return w.db.prepare("SELECT * FROM program_events WHERE kind = 'program.ledger' ORDER BY id ASC").all()
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

/** A hand-built `em_owed` fact — the exact shape `laneFactsFor` feeds the ledger. */
function emOwedFact(kind, sinceIso, { addressed = false, waitingOn = null } = {}) {
  return { em_owed: { wait: { kind, since: sinceIso, waiting_on: waitingOn }, addressed } };
}

// --- the reason, over hand-built rows -------------------------------------------------------------

test('an unaddressed EXTERNAL wait at 6m is `em_owed_wait`, since = the wait start', () => {
  const at = iso(T0 - 6 * MIN);
  const wait = { kind: 'external', url: 'file:///tmp/x', check: 'synthetic check' };
  // The lane row carries its own `waiting_on_json` (lib/program/report.js moves it with every waiting
  // report), so the row's `waiting_on` is the lane's wait — the SAME dependency the fact names.
  const lane = { ticketId: 'tk_ext', slug: 'lane-ext', stallCount: 0, waitingOn: { ...wait } };
  const row = ledgerRowFor(lane, [{ at, state: 'waiting', waitingOn: wait }], emOwedFact('external', at, { waitingOn: wait }), T0);
  assert.equal(row.reason, 'em_owed_wait');
  assert.equal(row.needs_em, true);
  assert.equal(row.since, at, 'the fact ages from the wait\'s OWN start');
  assert.deepEqual(row.waiting_on, wait, 'the row still shows what the lane waits on');
  assert.equal(LEDGER_REASONS.includes('em_owed_wait'), true, 'the word is in the shared vocabulary');
  // The tick over such a row is a PUSH (the `program.ledger:needs_em` class), never a 24 h ride.
  assert.equal(keyFor('program.ledger', { reason: 'needs_em' }), 'program.ledger:needs_em');
  assert.equal(verdictFor('program.ledger', { reason: 'needs_em' }), 'push');
});

test('under 5 min the same external wait is NOT yet `em_owed_wait`', () => {
  const at = iso(T0 - 4 * MIN);
  const lane = { ticketId: 'tk_ext', slug: 'lane-ext', stallCount: 0 };
  const row = ledgerRowFor(lane, [{ at, state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' } }], emOwedFact('external', at), T0);
  assert.equal(row.reason, null, 'the 5-min due has not passed');
  assert.equal(row.needs_em, false);
  // The boundary is INCLUSIVE, exactly like `em_wait`/`timer_expired`: at 5 min it fires.
  const atBoundary = iso(T0 - 5 * MIN);
  const boundary = ledgerRowFor(lane, [{ at: atBoundary, state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' } }], emOwedFact('external', atBoundary), T0);
  assert.equal(boundary.reason, 'em_owed_wait');
});

test('an ADDRESSED wait is skipped — an EM `lane.message` after since clears it', () => {
  const at = iso(T0 - 30 * MIN);
  const lane = { ticketId: 'tk_ext', slug: 'lane-ext', stallCount: 0 };
  const reports = [{ at, state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' } }];
  // The fact says CTM spoke to the lane at/after `since`: the EM is never paged for a wait it cleared.
  const row = ledgerRowFor(lane, reports, emOwedFact('external', at, { addressed: true }), T0);
  assert.equal(row.reason, null);
  assert.equal(row.needs_em, false);
  // A fact that is anything but `addressed:true` does not suppress the reason (the leaf returned a wait).
  assert.equal(ledgerRowFor(lane, reports, emOwedFact('external', at, { addressed: false }), T0).reason, 'em_owed_wait');
});

test('kind `em` keeps `em_wait` — `em_owed_wait` owns only `external`/`worker`', () => {
  const at = iso(T0 - 11 * MIN);
  const lane = { ticketId: 'tk_em', slug: 'lane-em', stallCount: 0 };
  const reports = [{ at, state: 'waiting', waitingOn: { kind: 'em', question_id: 'q_1' } }];
  // Even with an `em_owed` fact present, an `em` wait is `em_wait`'s (the two reasons are mutually
  // exclusive by kind), so the 58-minute fix never double-names one wait.
  const row = ledgerRowFor(lane, reports, emOwedFact('em', at), T0);
  assert.equal(row.reason, 'em_wait');
  assert.equal(row.needs_em, true);
  assert.equal(row.since, at);
});

test('`em_owed_wait` outranks `silent` but is beaten by a higher fact', () => {
  const at = iso(T0 - 30 * MIN);
  const lane = { ticketId: 'tk_ext', slug: 'lane-ext', stallCount: 5 };
  const reports = [{ at, state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' } }];
  const fact = emOwedFact('external', at);
  assert.equal(ledgerRowFor(lane, reports, { ...fact, silence: { silent: true, sinceMs: T0 - 40 * MIN } }, T0).reason,
    'em_owed_wait', 'a named wait is more specific than an inference');
  assert.equal(ledgerRowFor(lane, reports, { ...fact, escalation: { reason: 'stalled' } }, T0).reason,
    'escalation_due', 'the precedence list above `em_wait` is untouched');
  assert.equal(ledgerRowFor(lane, reports, { ...fact, unacked_corrections: [{ id: 1, at: iso(T0 - 40 * MIN) }] }, T0).reason,
    'unacked_correction');
});

// --- the same fact through the REAL tick (the fact builder is the reader under test here) ---------

test('(e2e): a FOREIGN-worker wait turns the tick into a PUSH naming `em_owed_wait`', async () => {
  const w = world({ laneCount: 1 });
  // The lane's own session is `sess-tl-1`; a worker whose recorded parent is anything else is foreign.
  w.db.exec('CREATE TABLE IF NOT EXISTS worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT)');
  w.db.prepare("INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES ('sess-w-foreign', 'sess-other')").run();
  // The lane's OWN worker, which the lane may move itself.
  w.db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)').run('sess-w-owned', w.tickets[0].sessionId);
  await report(w, w.tickets[0], { at: T0 - 6 * MIN, state: 'waiting', waitingOn: { kind: 'worker', ctm_session_id: 'sess-w-foreign' } });
  const { router, clock } = makeRouter(w);
  const summary = await tickFor(w, { clock, router }).tickOnce();
  assert.deepEqual(summary, { programs: 1, rows: 1, pushes: 1 }, 'a foreign-worker wait is a push');
  const rows = ledgerRows(w);
  assert.equal(rows[0].next_retry_at_ms, rows[0].created_at_ms, 'a push row is due now');
  const waiting = rows[0].payload.lanes.find((row) => row.slug === w.tickets[0].slug);
  assert.equal(waiting.reason, 'em_owed_wait');
  assert.equal(waiting.needs_em, true);
  assert.equal(waiting.since, iso(T0 - 6 * MIN), 'since is the wait\'s own start');
});

test('(e2e): an OWN-worker wait is quiet — the lane can resume it itself', async () => {
  const w = world({ laneCount: 1 });
  w.db.exec('CREATE TABLE IF NOT EXISTS worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT)');
  w.db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)').run('sess-w-owned', w.tickets[0].sessionId);
  await report(w, w.tickets[0], { at: T0 - 30 * MIN, state: 'waiting', waitingOn: { kind: 'worker', ctm_session_id: 'sess-w-owned' } });
  const { router, clock } = makeRouter(w);
  const summary = await tickFor(w, { clock, router }).tickOnce();
  assert.deepEqual(summary, { programs: 1, rows: 1, pushes: 0 }, 'an owned worker is the lane\'s to move — no push');
  const rows = ledgerRows(w);
  assert.equal(rows[0].payload.reason, 'quiet');
  assert.ok(rows[0].payload.lanes.every((row) => row.needs_em === false && row.reason === null));
});
