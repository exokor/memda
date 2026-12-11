'use strict';

// @test-inputs: ../lib/program/progress-ledger.js ../lib/program/progress-ledger-flag.js ../lib/program/watchdog-wiring.js ../lib/program/em-wait-answered.js ../lib/program/program-ops.js ../lib/program/lane-decision-doors.js ../lib/program/events.js ../lib/program/events-render.js ../lib/program/delivery-class.js ../lib/program/report.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/program/owner-questions.js ../lib/program/events/ ../lib/program/lane-evidence.js

// THE PROGRESS LEDGER.
//
// The claim this file exists to pin is the push bound, measured rather than asserted in prose:
//
//   * a tick over a program whose lanes all have needs_em:false writes ONE row, 24 h out, and
//     delivers nothing (no `delivered_at_ms`). The quiet-tick claim now lives in a case whose
//     fixture keeps the wait under EM_WAIT_DUE_MS;
//   * a tick with ≥ 1 needs_em lane writes exactly ONE push row, due now, whose payload lists
//     every affected lane;
//   * with 20 lanes needing the EM, still exactly one push row per program per tick;
//   * the five retired kinds write NO row, and with the flag off they write today's;
//   * CTM_PROGRAM_LEDGER_MS=60000 clamps to 300000, and unset/empty/'0' get the parser's own
//     semantics per token;
//   * no tick parks, ends, re-models or resumes a lane;
//   * the "progress reports never wake" golden still holds;
//   * 20 lanes needing the EM × 100 ticks = exactly 100 program.ledger rows, never two in one
//     tick, every row naming all 20 — and the counterfactual five-per-event count on the same
//     fixture (printed) is strictly larger.
//
// A lane whose NEWEST report is a `waiting` on its EM (`waiting_on.kind === 'em'`) that nobody
// answered for ≥ EM_WAIT_DUE_MS (10 min) is a `needs_em` fact with `reason:'em_wait'`, so the 15-min
// tick re-pushes it instead of filing `quiet` (a ride held 24 h). The claims pinned here:
//
//   * a `waiting` report on `{kind:'em'}` 11 min old ⇒ row `reason:'em_wait'`, `needs_em:true`,
//     and the tick is a PUSH (`reason:'needs_em'`, program.ledger:needs_em);
//   * the same at 9 min ⇒ tick `reason:'quiet'`;
//   * `waiting_on:{kind:'worker'}` at 30 min ⇒ not `em_wait`;
//   * a lane with an `escalation` fact AND an em wait ⇒ `escalation_due` wins (it also outranks
//     `silent`);
//   * the rendered EM line for an `em_wait` row names the lane slug and the minutes waited.
//
// A lane whose newest report is a `waiting` on a `timer` (`waiting_on:{kind:'timer', until}`,
// lib/program/stage.js#WAITING_ON_SHAPES — `until` is an ISO stamp at most TIMER_MAX_MS ahead) that
// `until` has already passed is the same shape of fact with the CLOCK as its addressee:
// `reason:'timer_expired'`, `needs_em:true`, `since` = the report's own `at` (like `em_wait`) and NO
// grace, because the wait's own `until` IS the deadline. Ranked immediately after `em_wait` (the two are
// mutually exclusive — a report names one wait) and above the inferred `silent`/`stalled`. Before this
// reason existed the row read `needs_em:false, reason:null` for ever, even for a lane whose wait had
// expired (see the timer cases below).
//
// The ledger tells the EM a fact ONCE and then reminds it on the owner-question ladder, so a
// repeatedly-reproduced fact is not re-pushed on every tick. The claims pinned here:
//
//   * `ledgerDueKeys` is the ladder — a never-pushed key is due; a key pushed at t is not due at
//     t+15 m, is due at t+30 m, not at t+45 m, due at t+2 h; never due at REMIND_MAX pushes;
//   * the fact key is `ticket_id|reason|since`, and a changed `since` is a NEW key (due at once);
//   * two ticks over the same needs-EM lane: the first row is `needs_em` (push), the second
//     `needs_em_known` (ride — the registry says so), and the 30 m / 2 h steps push again;
//   * a second lane with a NEW fact pushes that tick, and the payload names both lanes;
//   * a restart (a fresh router, the same database) re-pushes nothing — the history is durable;
//   * CTM_WAKE_BUDGET=0 keeps today's behaviour: every ledger row is a push;
//   * an unreadable history REPORTS and reads as empty, so the tick pushes (never to silence);
//   * the 24 h simulated ledger: a stuck lane pushed on the ladder only, every flap at once,
//     and a restart at hour 7 re-pushing nothing.
//
// Tier: unit. A real in-memory program store, the REAL event router (so push/ride/drop verdicts and
// the retirement are the production ones), a fake clock and an explicit `env` — no port, no
// process, no wall clock for a decision.

const assert = require('node:assert/strict');
const test = require('node:test');
// `describe` groups this file's usage-limit row cases (the rest of the file is flat `test`s).
const { describe } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore, QUESTION_SETTLE_STATES, programQuestionGet } = require('../lib/storage/program-store');
const { createEventRouter } = require('../lib/program/events');
const { recordReport } = require('../lib/program/report');
// The real EM answer door — USED to settle the question the answered-wait test reports on.
const { laneAnswer } = require('../lib/program/program-ops');
// The fact under test for the answered-wait cases (folded here from the former
// tests/program-em-wait-answered.test.js — this file's closure already reaches report/program-ops/store,
// so no separate file is needed and no new test file adds import-graph reach).
const { emWaitAnsweredFact } = require('../lib/program/em-wait-answered');
const { createProgressLedgerTick, startProgressLedgerLoop, readLedgerPushes } = require('../lib/program/watchdog-wiring');
const { WATCHDOG, UNACTED_LANE_MESSAGE_MS, UNACTED_LANE_MESSAGE_MAX_AGE_MS } = require('../lib/program/watchdog');
const {
  ledgerFor, ledgerRowFor, ledgerPayload, isRetiredAlertFact, reviewStuckSince, LEDGER_REASONS, dialogRowOf,
  RETIRED_ALERT_KEYS, PROGRESS_WINDOW_MS, STALL_ALERT_AT, REVIEW_STUCK_MS,
  // A lane waiting on its EM for this long
  // is a `needs_em` fact (EM_WAIT_DUE_MS = the lane-question default window).
  EM_WAIT_DUE_MS,
  // The fact key and the reminder ladder.
  ledgerFactKeys, ledgerDueKeys,
} = require('../lib/program/progress-ledger');
const { verdictFor, keyFor } = require('../lib/program/delivery-class');
const { eventLine } = require('../lib/program/events-render');
const { REMIND_AGES_MS, REMIND_MAX } = require('../lib/program/owner-questions');
const { progressLedgerEnabled, progressLedgerIntervalMs, LEDGER_MS_DEFAULT, LEDGER_MS_MIN } = require('../lib/program/progress-ledger-flag');
const { UNACKED_CORRECTION_MS, UNACKED_CORRECTION_MAX_AGE_MS } = require('../lib/program/lane-message-kind');
const { getLane, latestReports } = require('../lib/program/store-read');
// The tick's re-derivation RULE, asserted directly (a pure function — no ledger fact can muddy it).
const { unverifiedReadyNow } = require('../lib/program/lane-evidence');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-16T12:00:00.000Z');
const MIN = 60_000;
const RIDE_HOLD_MS = 86_400_000;

const iso = (ms) => new Date(ms).toISOString();

// --- fixtures -------------------------------------------------------------------------------------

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

/**
 * The REAL router.
 * `clock` lets a caller SHARE one clock between two routers — the restart case, where the
 * second process must stamp rows with the same wall clock as the first.
 */
function makeRouter(w, { t = T0, env = {}, clock = null } = {}) {
  const c = clock || { t };
  const router = createEventRouter({
    store: w.mutate, db: w.db, now: () => c.t, sessionAlive: () => true, isIdle: () => true,
    env, submit: async () => ({ ok: true }),
  });
  return { router, clock: c };
}

function tickFor(w, { clock, router, env = {}, readLandingJob = null, silenceReaders = null }) {
  return createProgressLedgerTick({
    db: () => w.db, router, now: () => clock.t, env, readLandingJob, silenceReaders,
  });
}

// In these fixtures, a job the queue calls LANDED is what makes a `ready` a VERIFIED
// hand-in, so the report-time reader answers a landed job. The tick reader answers a job the queue has
// NOT settled, so neither the settled wait nor the twice-failed branch can fire and steal the reason
// from the review record.
const QUEUED_JOB = Object.freeze({ job_id: 'job_1', state: 'queued', branch: 'main' });
const readQueuedJob = () => QUEUED_JOB;
const LANDED_JOB = Object.freeze({ job_id: 'job_1', state: 'landed', branch: 'main' });
const readLandedJob = () => LANDED_JOB;

/** One report through the real door (the report row is what the ledger reads for `ready_open`). */
function report(w, lane, { at, state = 'progress', summary = 'working', waitingOn = null }) {
  return recordReport(
    { ctmSessionId: lane.sessionId, state, summary, waiting_on: waitingOn, question: null },
    { db: w.db, mutate: w.mutate, now: () => new Date(at) },
  );
}

/**
 * A verified hand-in: a `ready` that NAMES a landing job the queue calls LANDED, so its
 * `unverified_ready` stays false and the REVIEW RECORD is the only fact left for the ledger to age.
 * The report is written through the real door, with the real evidence reader wired (a job the queue
 * calls landed), exactly as production does. The TICK reader stays `readQueuedJob` — a job the queue
 * has not settled — so neither the settled wait nor the twice-failed branch can fire and steal the
 * reason from the review record.
 */
function verifiedReady(w, lane, { at, jobId = 'job_1' }) {
  return recordReport(
    { ctmSessionId: lane.sessionId, state: 'ready', summary: 'handed in', question: null, landing_job_id: jobId },
    {
      db: w.db, mutate: w.mutate, now: () => new Date(at),
      evidenceReaders: { readLandingJob: readLandedJob },
    },
  );
}

/** A review record, written the one way lib/program/lane-review.js#writeReview writes it. */
function writeReview(w, lane, record) {
  w.mutate('programLaneUpdate', {
    ticketId: lane.ticketId, reviewJson: JSON.stringify(record), updatedAt: iso(T0),
  });
}

function messageRow(w, lane, { at, kind, text = 'do the thing', state = 'delivered' }) {
  const payload = kind === undefined ? { text, from: EM } : { text, from: EM, kind };
  const { id } = w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: lane.sessionId, kind: 'lane.message',
    payloadJson: JSON.stringify(payload), nextRetryAtMs: at, createdAtMs: at,
  });
  if (state === 'delivered') w.mutate('programEventSettle', { id: String(id), state: 'delivered', deliveredAtMs: at, nowMs: at });
  return Number(id);
}

function ledgerRows(w) {
  return w.db.prepare("SELECT * FROM program_events WHERE kind = 'program.ledger' ORDER BY id ASC").all()
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

function laneRow(w, ticketId) {
  return w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
}

// --- the pure composer -----------------------------------------------------------------------------

test('ledgerFor answers with one row per open lane, in lane order, the reasons at most', () => {
  assert.deepEqual([...LEDGER_REASONS], [
    // A lane CTM could not restart is ranked FIRST (see lib/program/progress-ledger.js#LEDGER_REASONS).
    'lane_gone',
    // The blocking screen ranks next, above `unlanded_work`: a lane held at a dialog (or a provider
    // usage limit) cannot land anything until the EM clears it. The two are mutually exclusive by
    // `dialog_kind`, so only their relative order is documentation.
    'lane_usage_limit', 'lane_blocked_dialog',
    // Then the branch whose tip is not on its target with no carrying job.
    'unlanded_work',
    'unacked_correction', 'unverified_ready', 'review_stuck',
    // A tool call a permission check refused — ranked below the blocking screen, above escalation_due.
    'lane_denied', 'escalation_due', 'em_wait',
    // The lane waits on an `external` check CTM never evaluates, or a
    // `worker` it does not own — ranked immediately after `em_wait` (lib/program/progress-ledger.js).
    'em_owed_wait',
    'timer_expired', 'silent', 'stalled', 'wait_resolved_no_report', 'ready_open',
    // An identity note beside the ranked reasons, and the one-shot boot row.
    'lane_machine_unknown', 'machine_restarted',
  ]);
  const lanes = [
    { ticketId: 'tk_1', slug: 'lane-one', stallCount: 0, waitingOn: { kind: 'em', question_id: 'q_1' } },
    { ticketId: 'tk_2', slug: 'lane-two', stallCount: 3 },
  ];
  const reportsByLane = { tk_2: [{ at: iso(T0 - MIN), state: 'progress' }] };
  const rows = ledgerFor({ id: 'prg_1' }, lanes, reportsByLane, {
    tk_1: { stage: { stage: 'working' }, unacked_corrections: [{ id: 4, at: iso(T0 - 40 * MIN) }] },
    tk_2: { stage: { stage: 'working' } },
  }, T0);
  assert.equal(rows.length, 2, 'every open lane gets a row');
  assert.deepEqual(rows[0], {
    ticket_id: 'tk_1', slug: 'lane-one', stage: { stage: 'working' },
    // A lane with no report and no activity stamp is NOT progressing (and not looping either: the
    // stall counter is what "looping" reads, and it is 0). The reason is still the fact that matters.
    progressing: false, looping: false, waiting_on: { kind: 'em', question_id: 'q_1' },
    needs_em: true, reason: 'unacked_correction', since: iso(T0 - 40 * MIN),
  });
  assert.equal(rows[1].reason, 'stalled', 'the counter at the alert line is the ledger\'s `stalled`');
  assert.equal(rows[1].looping, true);
  assert.equal(rows[1].progressing, false);
  assert.equal(rows[1].since, iso(T0 - MIN), 'the fact ages from the lane\'s newest report');
  // `progressing` is the report cadence: a report inside the tick window is progress, one outside it
  // is not — and a lane created inside the window with no report yet is new rather than stalled.
  const fresh = ledgerRowFor({ ticketId: 'tk_4', slug: 'lane-four', stallCount: 0, createdAt: iso(T0 - MIN) },
    [], {}, T0);
  assert.equal(fresh.progressing, true);
  assert.equal(ledgerRowFor({ ticketId: 'tk_5', slug: 'lane-five', stallCount: 0 }, [{ at: iso(T0 - 20 * MIN), state: 'progress' }], {}, T0).progressing,
    false, 'a report older than the tick window is not progress');
  assert.equal(ledgerRowFor({ ticketId: 'tk_6', slug: 'lane-six', stallCount: 0 }, [{ at: iso(T0 - MIN), state: 'progress' }], {}, T0).progressing,
    true, 'a report inside the tick window is');
  // A lane with nothing wrong is quiet, and its row carries no reason at all.
  const quiet = ledgerRowFor({ ticketId: 'tk_3', slug: 'lane-three', stallCount: 0 }, [], {}, T0);
  assert.deepEqual(quiet, {
    ticket_id: 'tk_3', slug: 'lane-three', stage: null, progressing: false, looping: false,
    waiting_on: null, needs_em: false, reason: null, since: null,
  });
  // The thresholds are pinned against their owners, never restated (the same discipline
  // tests/lane-silence.test.js keeps): the tick window and the stall alert line.
  assert.equal(PROGRESS_WINDOW_MS, 900_000);
  assert.equal(LEDGER_REASONS.length, 18); // the additions since the original set: lane_usage_limit, lane_denied, em_owed_wait and the machine facts
  // EM_WAIT_DUE_MS is 10 min, the lane-question default window (lib/program/watchdog.js
  // questionStepOnce's "No EM answer in 10 min"). Pinned here beside the ledger's other thresholds.
  assert.equal(EM_WAIT_DUE_MS, 10 * 60_000);
  assert.equal(REVIEW_STUCK_MS, 3_600_000, 'one hour, pinned here beside the ledger\'s other thresholds');
  assert.equal(STALL_ALERT_AT, WATCHDOG.stallAlertAt);
  assert.equal(PROGRESS_WINDOW_MS, LEDGER_MS_DEFAULT);
  // The unacked-correction window is the same constant the lane-message reader uses, not a second one.
  assert.equal(UNACKED_CORRECTION_MS, UNACTED_LANE_MESSAGE_MS);
  assert.equal(UNACKED_CORRECTION_MAX_AGE_MS, UNACTED_LANE_MESSAGE_MAX_AGE_MS);
});

test('the payload joins every lane, counts the ones that need the EM and names the trade', () => {
  const rows = [
    { needs_em: true, reason: 'unverified_ready' },
    { needs_em: false, reason: null },
    { needs_em: true, reason: 'stalled' },
  ];
  assert.deepEqual(ledgerPayload(rows), {
    lanes: rows, needs_em_count: 2, suppressed_count: 1, dropped_rows: RETIRED_ALERT_KEYS.length,
  });
  assert.deepEqual(ledgerPayload(undefined), {
    lanes: [], needs_em_count: 0, suppressed_count: 0, dropped_rows: 5,
  });
});

// --- the period and its clamp -----------------------------------------------------------------------

test('CTM_PROGRAM_LEDGER_MS is the flag parser\'s number, clamped up to 300000', () => {
  assert.equal(progressLedgerIntervalMs({}), LEDGER_MS_DEFAULT, 'unset reads the default');
  assert.equal(progressLedgerIntervalMs({ CTM_PROGRAM_LEDGER_MS: '' }), LEDGER_MS_DEFAULT, 'empty reads the default');
  assert.equal(progressLedgerIntervalMs({ CTM_PROGRAM_LEDGER_MS: '60000' }), LEDGER_MS_MIN, 'below the floor is clamped UP');
  assert.equal(progressLedgerIntervalMs({ CTM_PROGRAM_LEDGER_MS: '299999' }), LEDGER_MS_MIN);
  assert.equal(progressLedgerIntervalMs({ CTM_PROGRAM_LEDGER_MS: '300000' }), LEDGER_MS_MIN, 'the floor itself is allowed');
  assert.equal(progressLedgerIntervalMs({ CTM_PROGRAM_LEDGER_MS: '1800000' }), 1_800_000, 'a larger period is honoured');
  // '0' is a NUMBER to the parser (0) and therefore clamps to the floor — never "off" (the switch is
  // CTM_PROGRAM_LEDGER, and the floor is what any value below it clamps to).
  assert.equal(progressLedgerIntervalMs({ CTM_PROGRAM_LEDGER_MS: '0' }), LEDGER_MS_MIN);
  assert.equal(progressLedgerIntervalMs({ CTM_PROGRAM_LEDGER_MS: 'nonsense' }), LEDGER_MS_DEFAULT, 'the parser\'s own fallback');
  // Registration is what makes `listFlags` and the stabilization registry agree about both switches.
  const flags = require('../lib/env-flags').listFlags();
  const on = flags.find((flag) => flag.name === 'CTM_PROGRAM_LEDGER');
  const ms = flags.find((flag) => flag.name === 'CTM_PROGRAM_LEDGER_MS');
  assert.equal(on.kind, 'bool');
  assert.equal(on.default, true);
  assert.equal(ms.kind, 'int');
  assert.equal(ms.default, LEDGER_MS_DEFAULT);
});

test('(flag half): CTM_PROGRAM_LEDGER is ON for unset/empty and OFF for the parser\'s falsy tokens', () => {
  assert.equal(progressLedgerEnabled({}), true);
  assert.equal(progressLedgerEnabled({ CTM_PROGRAM_LEDGER: '' }), true);
  assert.equal(progressLedgerEnabled({ CTM_PROGRAM_LEDGER: '1' }), true);
  for (const token of ['0', 'false', 'no', 'off']) {
    assert.equal(progressLedgerEnabled({ CTM_PROGRAM_LEDGER: token }), false, token);
  }
  assert.equal(typeof progressLedgerEnabled(), 'boolean', 'no injected env reads the process env, and never throws');
});

// --- the five retired rows --------------------------------------------------------------------------

test('the five retired alert reasons are exactly the registry\'s five, by its own resolver', () => {
  assert.deepEqual([...RETIRED_ALERT_KEYS], [
    'watchdog.alert:stall',
    'watchdog.alert:wait_resolved_no_report',
    'watchdog.alert:idle_done',
    'watchdog.alert:unacted_lane_message',
    'watchdog.alert:lane_ready_open',
  ]);
  for (const key of RETIRED_ALERT_KEYS) {
    const [kind, reason] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    assert.equal(isRetiredAlertFact(kind, { type: reason }), true, `${key} resolves to itself`);
    // A payload that carries more than the reason (the producers write lane/stall_count/idle_ms) is the
    // SAME fact: `keyFor` resolves the reason field first, so nothing about the extra keys can move it.
    assert.equal(isRetiredAlertFact(kind, { type: reason, lane: 'lane-one', stall_count: 3 }), true);
  }
  // A reason that is NOT retired keeps the registry's own verdict — the retirement is per FACT, and the
  // two pushes beside these five (`lane_silent`, `lane_question_escalated`) are untouched.
  assert.equal(isRetiredAlertFact('watchdog.alert', { type: 'lane_silent' }), false);
  assert.equal(isRetiredAlertFact('watchdog.alert', { type: 'lane_question_escalated' }), false);
  assert.equal(isRetiredAlertFact('watchdog.alert', { type: 'budget_exceeded' }), false);
  assert.equal(isRetiredAlertFact('lane.stage', { reason: 'working' }), false, 'only watchdog.alert reasons are in the set');
  // The row-level claim (no `program_events` row is ever written for them) is asserted below, on the
  // real door, so "the store op is never called" is read off the table rather than off a call count.
  assert.equal(RIDE_HOLD_MS, 86_400_000, 'teaches no new hold: the five keep the 24 h clock when they are sent');
});

test('the five retired reasons write no row while the ledger is on; flag off restores today\'s verdicts', async () => {
  const retired = [
    { type: 'stall', lane: 'lane-1', stall_count: 3, idle_ms: 60 * MIN },
    { type: 'wait_resolved_no_report', lane: 'lane-1', job_id: 'job_1', settled_at: iso(T0) },
    { type: 'idle_done', lane: 'lane-1', idle_ms: 90 * MIN },
    { type: 'unacted_lane_message', lane: 'lane-1', event_id: 12, alert: 'lane lane-1 has not acted' },
    { type: 'lane_ready_open', lane: 'lane-1', report_at: iso(T0) },
  ];
  // Flag ON (the source default): the store op is never called for any of them, and no row exists.
  const on = world({});
  const onRouter = makeRouter(on).router;
  for (const alert of retired) {
    assert.equal(isRetiredAlertFact('watchdog.alert', alert), true, `${alert.type} is one of the five`);
    assert.deepEqual(await onRouter.onWatchdogAlert({ programId: on.programId, alert }), []);
  }
  assert.equal(on.db.prepare('SELECT count(*) AS n FROM program_events').get().n, 0,
    'not one row was written for a retired alert — not even a ride row');
  // A reason that is NOT retired keeps the registry's own verdict: the retirement is per FACT, so the
  // two pushes beside these five are untouched (their facts are not carried by any ledger tick).
  assert.deepEqual(await onRouter.onWatchdogAlert({ programId: on.programId, alert: { type: 'lane_question_escalated' } }),
    [1], 'a non-retired alert is still written');

  // Flag OFF: every one of them is written again, exactly as it was reviewed (all five are RIDE, so the
  // row is held 24 h out and never wakes a session on its own).
  const off = world({});
  const offRouter = makeRouter(off, { env: { CTM_PROGRAM_LEDGER: '0' } }).router;
  for (const alert of retired) {
    const ids = await offRouter.onWatchdogAlert({ programId: off.programId, alert });
    assert.equal(ids.length, 1, `${alert.type} writes its reviewed ride row with the ledger off`);
  }
  const offRows = off.db.prepare("SELECT * FROM program_events WHERE kind = 'watchdog.alert'").all();
  assert.equal(offRows.length, 5);
  for (const row of offRows) {
    assert.equal(row.next_retry_at_ms - row.created_at_ms, RIDE_HOLD_MS, 'RIDE_HOLD_MS = 24 h');
  }
});

// --- a lane waiting on its EM is a needs_em fact ----------------------------

// This test pins the newer behaviour: whereas the quiet-tick path filed a lane whose newest report is
// `waiting` on its EM as `reason:'quiet'` (a `ride` row held 24 h, so the EM was never re-woken), the
// ledger makes it a `needs_em` fact once the wait is ≥ EM_WAIT_DUE_MS. The fixture's wait is therefore
// 11 min and the tick is a PUSH (`reason:'needs_em'`, one lane `em_wait`); the old quiet-tick content
// is kept with a < 10 min age.
test('a lane waiting on its EM for 11 min is `em_wait` — the tick is a PUSH, not quiet', async () => {
  const w = world({ laneCount: 2 });
  await report(w, w.tickets[0], { at: T0 - MIN, state: 'progress' });
  await report(w, w.tickets[1], { at: T0 - 11 * MIN, state: 'waiting', waitingOn: { kind: 'em', question_id: 'q_1' } });
  const { router, clock } = makeRouter(w);
  const tick = tickFor(w, { clock, router });
  const summary = await tick.tickOnce();
  assert.deepEqual(summary, { programs: 1, rows: 1, pushes: 1 }, 'a lane waiting on its EM is a push');
  const rows = ledgerRows(w);
  assert.equal(rows.length, 1, 'exactly ONE program.ledger row');
  assert.equal(rows[0].next_retry_at_ms, rows[0].created_at_ms, 'a push row is due now, never held 24 h out');
  assert.equal(rows[0].payload.reason, 'needs_em');
  assert.equal(rows[0].payload.needs_em_count, 1);
  assert.equal(rows[0].payload.suppressed_count, 1);
  assert.equal(rows[0].payload.lanes.length, 2, 'the payload carries every open lane, needs_em or not');
  assert.equal(rows[0].payload.at, iso(T0));
  const waiting = rows[0].payload.lanes.find((row) => row.slug === w.tickets[1].slug);
  assert.equal(waiting.reason, 'em_wait');
  assert.equal(waiting.needs_em, true);
  assert.equal(waiting.since, iso(T0 - 11 * MIN), 'the fact ages from the lane\'s newest report');
  // The row rides the push class: the registry resolves it to program.ledger:needs_em (push).
  assert.equal(keyFor('program.ledger', { reason: rows[0].payload.reason }), 'program.ledger:needs_em');
  assert.equal(verdictFor('program.ledger', { reason: rows[0].payload.reason }), 'push');
  // The other lane is untouched: it is neither `em_wait` nor needs_em.
  assert.ok(rows[0].payload.lanes
    .filter((row) => row.slug !== w.tickets[1].slug)
    .every((row) => row.needs_em === false && row.reason === null));
});

test('under 10 min the same lane is QUIET; a `worker` wait is never `em_wait`', async () => {
  // 9 min < EM_WAIT_DUE_MS — the old quiet-tick case, kept with a < 10 min age: ONE row, 24 h out,
  // nothing delivered, reason `quiet`, no lane needs the EM.
  const w = world({ laneCount: 2 });
  await report(w, w.tickets[0], { at: T0 - MIN, state: 'progress' });
  await report(w, w.tickets[1], { at: T0 - 9 * MIN, state: 'waiting', waitingOn: { kind: 'em', question_id: 'q_1' } });
  const { router, clock } = makeRouter(w);
  const summary = await tickFor(w, { clock, router }).tickOnce();
  assert.deepEqual(summary, { programs: 1, rows: 1, pushes: 0 });
  const rows = ledgerRows(w);
  assert.equal(rows.length, 1, 'exactly ONE program.ledger row');
  assert.equal(rows[0].next_retry_at_ms - rows[0].created_at_ms, RIDE_HOLD_MS, 'a quiet tick rides 24 h out');
  assert.equal(rows[0].payload.reason, 'quiet');
  assert.equal(rows[0].payload.needs_em_count, 0);
  assert.ok(rows[0].payload.lanes.every((row) => row.needs_em === false && row.reason === null));

  // (b) A `worker` wait 30 min old is NOT `em_wait`: the lane is not waiting on its EM.
  const workerWait = ledgerRowFor(
    { ticketId: 'tk_w', slug: 'lane-worker', stallCount: 0 },
    [{ at: iso(T0 - 30 * MIN), state: 'waiting', waitingOn: { kind: 'worker', ctm_session_id: 'sess-w' } }],
    {}, T0,
  );
  assert.equal(workerWait.reason, null);
  assert.equal(workerWait.needs_em, false);
});

test('a higher-ranked fact wins — `escalation_due` beats `em_wait`', () => {
  const row = ledgerRowFor(
    { ticketId: 'tk_e', slug: 'lane-escalated', stallCount: 0 },
    [{ at: iso(T0 - 30 * MIN), state: 'waiting', waitingOn: { kind: 'em', question_id: 'q_1' } }],
    { escalation: { reason: 'stalled' } }, T0,
  );
  assert.equal(row.reason, 'escalation_due');
  // And `em_wait` outranks `silent` — the lane that says it waits on its EM is more specific than one
  // that merely went quiet.
  const silentEm = ledgerRowFor(
    { ticketId: 'tk_s', slug: 'lane-silent-em', stallCount: 0 },
    [{ at: iso(T0 - 30 * MIN), state: 'waiting', waitingOn: { kind: 'em', question_id: 'q_1' } }],
    { silence: { silent: true, sinceMs: T0 - 40 * MIN } }, T0,
  );
  assert.equal(silentEm.reason, 'em_wait');
});

test('the rendered EM line for an `em_wait` row names the lane slug and the minutes waited', () => {
  const row = ledgerRowFor(
    { ticketId: 'tkt-em-wait', slug: 'lane-em-wait', stallCount: 0 },
    [{ at: iso(T0 - 11 * MIN), state: 'waiting', waitingOn: { kind: 'em', question_id: 'q_1' } }],
    {}, T0,
  );
  assert.equal(row.reason, 'em_wait');
  const line = eventLine(
    { kind: 'program.ledger', payload: { lanes: [row], needs_em_count: 1, reason: 'needs_em' } },
    { nowMs: T0 },
  );
  assert.equal(line, 'program ledger: 1 lane(s) need you — lane lane-em-wait has waited 11 min for you');
  // The short `slug — reason` shape still applies to every other reason on the same line.
  const mixed = eventLine({
    kind: 'program.ledger',
    payload: {
      lanes: [row, { ticket_id: 'tkt-other', slug: 'lane-other', reason: 'escalation_due', needs_em: true }],
      needs_em_count: 2,
      reason: 'needs_em',
    },
  }, { nowMs: T0 });
  assert.match(mixed, /lane lane-em-wait has waited 11 min for you/);
  assert.match(mixed, /lane-other — escalation_due$/);
});

// The held-push follow-up: an ANSWERED question stops the em_wait clock. The ledger reads
// `em_wait_answered` (lib/program/em-wait-answered.js#emWaitAnsweredFact, wired in
// lib/program/watchdog-wiring.js#laneFactsFor) and skips `em_wait` when it stands, so the EM is never
// paged for a wait it already satisfied. The claims: with NO fact the same lane still reads `em_wait`;
// with the fact `{answered:true}` the reason is null and `needs_em` is false (unless another reason
// applies) — and NOTHING else about the row changes; and end to end through `ledgerFor`+`laneFactsFor`
// (the real tick), answering through the real `laneAnswer` door turns the next tick quiet for that lane.
test('the `em_wait_answered` fact skips `em_wait`, and only `em_wait`', () => {
  const lane = { ticketId: 'tk_ans', slug: 'lane-answered', stallCount: 0, waitingOn: { kind: 'em', question_id: 'q_1' } };
  const reports = [{ at: iso(T0 - 30 * MIN), state: 'waiting', waitingOn: { kind: 'em', question_id: 'q_1' } }];
  // No fact (today's behaviour): the wait is past EM_WAIT_DUE_MS ⇒ `em_wait`.
  const waiting = ledgerRowFor(lane, reports, {}, T0);
  assert.equal(waiting.reason, 'em_wait');
  assert.equal(waiting.needs_em, true);
  // The fact says the EM answered: no em_wait, no needs_em — but the row still shows what the lane waits ON.
  const answered = ledgerRowFor(lane, reports, { em_wait_answered: { answered: true, at: iso(T0 - 20 * MIN) } }, T0);
  assert.equal(answered.reason, null);
  assert.equal(answered.needs_em, false);
  assert.deepEqual(answered.waiting_on, { kind: 'em', question_id: 'q_1' });
  // A fact that is anything but `answered:true` (the leaf returned null) does not suppress the reason.
  assert.equal(ledgerRowFor(lane, reports, { em_wait_answered: null }, T0).reason, 'em_wait');
  assert.equal(ledgerRowFor(lane, reports, { em_wait_answered: { answered: false } }, T0).reason, 'em_wait');
  // No other reason moves: a HIGHER-ranked fact still wins with the answered fact present, and the pure
  // suppression never turns a lane into an escalation or a silence.
  assert.equal(ledgerRowFor(
    lane, reports, { em_wait_answered: { answered: true, at: iso(T0 - 20 * MIN) }, escalation: { reason: 'stalled' } }, T0,
  ).reason, 'escalation_due', 'the precedence list is untouched — the suppression is local to em_wait');
  assert.equal(LEDGER_REASONS.includes('em_wait'), true, 'the vocabulary is unchanged');
});

test('answering through the real door turns the next tick quiet for that lane', async () => {
  const w = world({ laneCount: 1 });
  const lane = w.tickets[0];
  // The program's EM must be a MEMBER for the real answer door to accept it (`requireEm`) — the shared
  // fixture only writes the TL rows, so this test adds the EM row it needs.
  w.mutate('programMemberUpsert', { ctmSessionId: EM, programId: w.programId, role: 'em', joinedAt: iso(T0) });
  // The lane files a question and waits on its EM for it — both through the real report recorder.
  const filed = await recordReport(
    { ctmSessionId: lane.sessionId, state: 'progress', summary: 'asking', question: 'Which branch?', default: 'main' },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0 - 30 * MIN) },
  );
  await report(w, lane, { at: T0 - 11 * MIN, state: 'waiting', waitingOn: { kind: 'em', question_id: filed.question_id } });

  const { router, clock } = makeRouter(w);
  const first = await tickFor(w, { clock, router }).tickOnce();
  assert.deepEqual(first, { programs: 1, rows: 1, pushes: 1 }, 'the OPEN question still needs the EM');
  const before = ledgerRows(w);
  assert.equal(before[before.length - 1].payload.lanes[0].reason, 'em_wait');
  assert.equal(before[before.length - 1].payload.reason, 'needs_em');

  // The EM answers — the REAL door settles the row `answered`.
  await laneAnswer(
    { callerSessionId: EM, questionIds: [filed.question_id], answer: 'main' },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0) },
  );

  // The next tick over the SAME rows is quiet for this lane: the wait clock stopped the moment the EM acted.
  const second = await tickFor(w, { clock, router }).tickOnce();
  assert.deepEqual(second, { programs: 1, rows: 1, pushes: 0 }, 'no push — nobody owes this wait any more');
  const after = ledgerRows(w);
  const row = after[after.length - 1].payload.lanes[0];
  assert.equal(row.reason, null);
  assert.equal(row.needs_em, false);
  assert.equal(after[after.length - 1].payload.reason, 'quiet');
});

// --- the `em_wait_answered` FACT itself (folded from the former
// tests/program-em-wait-answered.test.js) ----------------------------------------------------------
//
// The pure-ledger claim above says "when the fact stands, em_wait is skipped". These pin the FACT: it is
// computed from the `program_questions` rows CTM already has (lib/program/em-wait-answered.js), over a
// real store, the real report recorder and the real EM answer door. The defect it closes: a lane files a
// question (`program_report` with `question`+`default`), reports `state:"waiting",
// waiting_on:{kind:"em", question_id}`, the EM answers through `laneAnswer` (the row settles `answered`) —
// yet the ledger kept ageing `em_wait` until the lane happened to report again.
//
//   * the named question still `open`, or not this lane's ⇒ null (the EM still owes an answer);
//   * the named question settled by the REAL `laneAnswer` door ⇒ `{answered:true, at:<settledAt>}`
//     — every settle state counts, and a lane `withdrawn` question ends the wait too;
//   * no `question_id`: `{answered:true, at}` when the lane filed ≥ 1 question at or before the
//     report's `at` and none of those is still open — a question filed AFTER the report is not
//     counted, and any still-open filed question yields null;
//   * a lane that never filed a question keeps today's behaviour ⇒ null;
//   * a newest report that is not a `waiting` on `{kind:'em'}` ⇒ null, whatever the rows say.

/** A program with ONE lane and its EM member, every row written through the real store. */
function ewaWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-em-wait', title: 'prog-em-wait', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}', createdAt: iso(T0),
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', joinedAt: iso(T0) });
  const session = 'sess-tl-1';
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-1', title: 'Lane 1', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: session, createdAt: iso(T0),
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: session, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
  return { db, store, mutate, programId, em: EM, session, ticketId };
}

/** One report through the real recorder, with an optional filed `question`+`default` (the wait's row). */
function ewaReport(w, { at, state = 'progress', waitingOn = null, question = null, defaultChoice = '' }) {
  return recordReport(
    { ctmSessionId: w.session, state, summary: 'working', waiting_on: waitingOn, question, default: defaultChoice },
    { db: w.db, mutate: w.mutate, now: () => new Date(at) },
  );
}

/** The newest-first `reports` array the ledger's fact receives. */
function ewaReportsOf(w, limit = 5) {
  return w.db.prepare('SELECT * FROM program_reports WHERE ticket_id = ? ORDER BY at DESC, id DESC LIMIT ?')
    .all(w.ticketId, limit)
    .map((row) => ({
      state: row.state,
      waitingOn: row.waiting_on_json ? JSON.parse(String(row.waiting_on_json)) : null,
      at: row.at,
    }));
}

/** A hand-built newest report the report DOOR would refuse (no `question_id`). */
const ewaSyntheticReport = ({ state = 'waiting', waitingOn = { kind: 'em' }, at = iso(T0 - 11 * MIN) } = {}) => ({
  state, waitingOn, at, ticketId: 'tk_unused',
});

test('the named question is still OPEN ⇒ null (the EM still owes the answer)', async () => {
  const w = ewaWorld();
  const filed = await ewaReport(w, { at: T0 - 30 * MIN, question: 'Which branch?', defaultChoice: 'main' });
  await ewaReport(w, { at: T0 - 11 * MIN, state: 'waiting', waitingOn: { kind: 'em', question_id: filed.question_id } });
  const fact = emWaitAnsweredFact({ db: w.db, lane: { ticketId: w.ticketId }, reports: ewaReportsOf(w) });
  assert.equal(fact, null, 'an open question does not stop the em_wait clock');
  assert.equal(programQuestionGet(w.db, filed.question_id).state, 'open');
});

test('the EM answers through the real laneAnswer door ⇒ {answered, at: settledAt}', async () => {
  const w = ewaWorld();
  const filed = await ewaReport(w, { at: T0 - 30 * MIN, question: 'Which branch?', defaultChoice: 'main' });
  const settledAt = iso(T0 - 5 * MIN);
  const out = await laneAnswer(
    { callerSessionId: EM, questionIds: [filed.question_id], answer: 'main' },
    { db: w.db, mutate: w.mutate, now: () => new Date(settledAt) },
  );
  assert.deepEqual(out.answered, [filed.question_id]);
  assert.equal(programQuestionGet(w.db, filed.question_id).state, 'answered');
  await ewaReport(w, { at: T0 - 11 * MIN, state: 'waiting', waitingOn: { kind: 'em', question_id: filed.question_id } });
  const fact = emWaitAnsweredFact({ db: w.db, lane: { ticketId: w.ticketId }, reports: ewaReportsOf(w) });
  assert.deepEqual(fact, { answered: true, at: settledAt }, 'the answered question stops the clock, named by its own settled_at');
});

test('every settled state ends the wait — including the lane\'s own `withdrawn`', async () => {
  for (const state of QUESTION_SETTLE_STATES) {
    const w = ewaWorld();
    const filed = await ewaReport(w, { at: T0 - 30 * MIN, question: 'Which branch?', defaultChoice: 'main' });
    const settledAt = iso(T0 - 4 * MIN);
    w.mutate('programQuestionSettle', { id: filed.question_id, state, settledAt });
    await ewaReport(w, { at: T0 - 11 * MIN, state: 'waiting', waitingOn: { kind: 'em', question_id: filed.question_id } });
    const fact = emWaitAnsweredFact({ db: w.db, lane: { ticketId: w.ticketId }, reports: ewaReportsOf(w) });
    assert.deepEqual(fact, { answered: true, at: settledAt }, `${state} is "the EM acted" — the wait is answered`);
  }
});

test('a question_id that is NOT this lane\'s ⇒ null', async () => {
  const w = ewaWorld();
  await ewaReport(w, { at: T0 - 30 * MIN, question: 'Which branch?', defaultChoice: 'main' });
  await ewaReport(w, { at: T0 - 11 * MIN, state: 'waiting', waitingOn: { kind: 'em', question_id: 'q_0000000000000000' } });
  assert.equal(emWaitAnsweredFact({ db: w.db, lane: { ticketId: w.ticketId }, reports: ewaReportsOf(w) }), null);
});

test('no question id — filed ≥ 1 at-or-before the report and none open ⇒ answered', async () => {
  const w = ewaWorld();
  const reportAt = T0 - 15 * MIN;
  // Filed BEFORE the report's `at`, settled.
  w.mutate('programQuestionInsert', {
    id: 'q_0000000000000001', ticketId: w.ticketId, question: 'branch?', defaultChoice: 'main',
    askedAt: iso(T0 - 30 * MIN), dueAt: iso(T0 - 20 * MIN),
  });
  w.mutate('programQuestionSettle', { id: 'q_0000000000000001', state: 'answered', answer: 'main', settledAt: iso(T0 - 20 * MIN) });
  // Filed AFTER the report's `at`: still open, and deliberately NOT counted.
  w.mutate('programQuestionInsert', {
    id: 'q_0000000000000002', ticketId: w.ticketId, question: 'later?', defaultChoice: 'yes',
    askedAt: iso(T0 - 5 * MIN), dueAt: iso(T0 + 5 * MIN),
  });
  const fact = emWaitAnsweredFact({
    db: w.db, lane: { ticketId: w.ticketId }, reports: [ewaSyntheticReport({ at: iso(reportAt) })],
  });
  assert.deepEqual(fact, { answered: true, at: iso(T0 - 20 * MIN) }, 'the settled at-or-before question answers the wait');
});

test('no question id — an OPEN filed question keeps the clock running ⇒ null', async () => {
  const w = ewaWorld();
  w.mutate('programQuestionInsert', {
    id: 'q_0000000000000001', ticketId: w.ticketId, question: 'branch?', defaultChoice: 'main',
    askedAt: iso(T0 - 30 * MIN), dueAt: iso(T0 - 20 * MIN),
  });
  w.mutate('programQuestionSettle', { id: 'q_0000000000000001', state: 'answered', answer: 'main', settledAt: iso(T0 - 25 * MIN) });
  w.mutate('programQuestionInsert', {
    id: 'q_0000000000000002', ticketId: w.ticketId, question: 'and the fixture?', defaultChoice: 'small',
    askedAt: iso(T0 - 20 * MIN), dueAt: iso(T0 - 10 * MIN),
  });
  assert.equal(
    emWaitAnsweredFact({ db: w.db, lane: { ticketId: w.ticketId }, reports: [ewaSyntheticReport({ at: iso(T0 - 15 * MIN) })] }),
    null,
    'one still-open filed question means the EM still owes the lane something',
  );
});

test('a lane that never filed a question keeps today\'s em_wait ⇒ null', async () => {
  const w = ewaWorld();
  // A real report whose wait names no question is refused by the door, so this branch is reached only by
  // a hand-written row — the fact still reads a REAL, empty question ledger and yields null.
  assert.equal(
    emWaitAnsweredFact({ db: w.db, lane: { ticketId: w.ticketId }, reports: [ewaSyntheticReport()] }),
    null,
    'no question was ever filed — the EM still owes the lane',
  );
});

test('a newest report that is not a waiting-on-em ⇒ null, whatever the rows say', async () => {
  const w = ewaWorld();
  const filed = await ewaReport(w, { at: T0 - 30 * MIN, question: 'Which branch?', defaultChoice: 'main' });
  w.mutate('programQuestionSettle', { id: filed.question_id, state: 'answered', settledAt: iso(T0 - 20 * MIN) });
  const rows = ewaReportsOf(w);
  assert.equal(emWaitAnsweredFact({
    db: w.db, lane: { ticketId: w.ticketId },
    reports: [{ state: 'progress', waitingOn: null, at: iso(T0 - 11 * MIN) }],
  }), null, 'a progress report is not an EM wait');
  assert.equal(emWaitAnsweredFact({
    db: w.db, lane: { ticketId: w.ticketId },
    reports: [{ state: 'waiting', waitingOn: { kind: 'timer', until: iso(T0) }, at: iso(T0 - 11 * MIN) }],
  }), null, 'a timer wait is a different fact');
  assert.equal(emWaitAnsweredFact({
    db: w.db, lane: { ticketId: w.ticketId },
    reports: [{ state: 'waiting', waitingOn: { kind: 'worker', ctm_session_id: 'sess-w' }, at: iso(T0 - 11 * MIN) }],
  }), null, 'a worker wait is a different fact');
  assert.equal(emWaitAnsweredFact({ db: w.db, lane: { ticketId: w.ticketId }, reports: [] }), null);
  assert.equal(emWaitAnsweredFact({ db: w.db, lane: { ticketId: w.ticketId }, reports: null }), null);
  assert.equal(emWaitAnsweredFact({ db: null, lane: { ticketId: w.ticketId }, reports: rows }), null,
    'no readable ledger is "no such question", never a throw');
});

// --- an EXPIRED `timer` wait is a needs_em fact --------------

// The newest report is `waiting` on `{kind:'timer', until:<past>}` ⇒ `reason:'timer_expired'`,
// `needs_em:true`, `since` = the report's own `at`. The reason sits in LEDGER_REASONS immediately
// after `em_wait` (with `em_owed_wait` between them).
test('a lane waiting on a timer whose `until` has passed is `timer_expired`', () => {
  const at = iso(T0 - 30 * MIN);
  const row = ledgerRowFor(
    { ticketId: 'tk_timer', slug: 'lane-timer', stallCount: 0 },
    [{ at, state: 'waiting', waitingOn: { kind: 'timer', until: iso(T0 - 5 * MIN) } }],
    {}, T0,
  );
  assert.equal(row.reason, 'timer_expired');
  assert.equal(row.needs_em, true);
  assert.equal(row.since, at, 'the fact ages from the report\'s own `at`, like `em_wait` — never the `until`');
  // The vocabulary is shared and ordered: the new word is present, exactly once, in its decided slot.
  assert.equal(LEDGER_REASONS.filter((reason) => reason === 'timer_expired').length, 1);
  assert.equal([...LEDGER_REASONS].indexOf('timer_expired'), [...LEDGER_REASONS].indexOf('em_owed_wait') + 1);
});

// `until` in the future ⇒ no reason; the boundary is INCLUSIVE (`at >= until`, no grace); an
// `external` wait carries no `until` and is deliberately unchanged.
test('a future `until` is quiet, the boundary is inclusive, and `external` is untouched', () => {
  const lane = { ticketId: 'tk_timer', slug: 'lane-timer', stallCount: 0 };
  const withUntil = (until) => ledgerRowFor(
    lane, [{ at: iso(T0 - 30 * MIN), state: 'waiting', waitingOn: { kind: 'timer', until } }], {}, T0,
  );
  assert.equal(withUntil(iso(T0 + 5 * MIN)).reason, null, 'a timer still ahead of the clock is not a fact');
  assert.equal(withUntil(iso(T0 + 5 * MIN)).needs_em, false);
  assert.equal(withUntil(iso(T0 + 5 * MIN)).since, null);
  assert.equal(withUntil(iso(T0)).reason, 'timer_expired', 'the instant `until` arrives the wait has failed (no grace)');
  assert.equal(withUntil(iso(T0 - MIN)).reason, 'timer_expired');
  // An `external` wait names url + check and carries no `until`: the rule reads `kind === 'timer'`, so a
  // 30-min-old external wait is exactly as quiet as it was before this reason existed.
  const external = ledgerRowFor(lane, [{
    at: iso(T0 - 30 * MIN), state: 'waiting', waitingOn: { kind: 'external', url: 'https://example.test/x', check: 'the flag is set' },
  }], {}, T0);
  assert.equal(external.reason, null);
  assert.equal(external.needs_em, false);
  // A hand-written `timer` row with no readable `until` cannot qualify — validateWaitingOn requires one,
  // so this is the only shape that can reach the rule unguarded, and it stays quiet.
  assert.equal(ledgerRowFor(lane, [{ at: iso(T0 - 30 * MIN), state: 'waiting', waitingOn: { kind: 'timer' } }], {}, T0).reason, null);
});

// The precedence slot — the higher-ranked facts beat it, and it beats the INFERRED reasons
// (`silent`, and the counter-driven `stalled`) because a named wait is more specific than an inference.
test('precedence — `unacked_correction`/`escalation_due` beat it; it beats `silent` and `stalled`', () => {
  const reports = [{ at: iso(T0 - 30 * MIN), state: 'waiting', waitingOn: { kind: 'timer', until: iso(T0 - 5 * MIN) } }];
  const lane = { ticketId: 'tk_timer', slug: 'lane-timer', stallCount: 5 };
  assert.equal(ledgerRowFor(lane, reports, { unacked_corrections: [{ id: 1, at: iso(T0 - 40 * MIN) }] }, T0).reason, 'unacked_correction');
  assert.equal(ledgerRowFor(lane, reports, { escalation: { reason: 'stalled' } }, T0).reason, 'escalation_due');
  assert.equal(ledgerRowFor(lane, reports, { silence: { silent: true, sinceMs: T0 - 40 * MIN } }, T0).reason,
    'timer_expired', 'a named, expired deadline outranks the inferred `silent`');
  assert.equal(ledgerRowFor(lane, reports, {}, T0).reason, 'timer_expired', 'and the counter-driven `stalled`');
});

// Through the REAL report door and the REAL router, an expired-timer lane makes the
// tick a PUSH whose payload carries the lane — the shape pins for `em_wait`.
test('the tick over an expired-timer lane is a PUSH carrying it as `timer_expired`', async () => {
  const w = world({ laneCount: 2 });
  await report(w, w.tickets[0], { at: T0 - MIN, state: 'progress' });
  await report(w, w.tickets[1], { at: T0 - 30 * MIN, state: 'waiting', waitingOn: { kind: 'timer', until: iso(T0 - 5 * MIN) } });
  const { router, clock } = makeRouter(w);
  const summary = await tickFor(w, { clock, router }).tickOnce();
  assert.deepEqual(summary, { programs: 1, rows: 1, pushes: 1 }, 'an expired timer is a push');
  const rows = ledgerRows(w);
  assert.equal(rows.length, 1, 'exactly ONE program.ledger row');
  assert.equal(rows[0].payload.reason, 'needs_em');
  assert.equal(rows[0].next_retry_at_ms, rows[0].created_at_ms, 'a push row is due now, never held 24 h out');
  const timerRow = rows[0].payload.lanes.find((row) => row.slug === w.tickets[1].slug);
  assert.equal(timerRow.reason, 'timer_expired');
  assert.equal(timerRow.needs_em, true);
  assert.equal(timerRow.since, iso(T0 - 30 * MIN));
});

test('a tick with one needs_em lane writes exactly ONE push row listing every affected lane', async () => {
  const w = world({ laneCount: 3 });
  // Two lanes are fine; the third handed in a `ready` CTM cannot vouch for (the record on the row).
  await report(w, w.tickets[0], { at: T0 - 5 * MIN, state: 'progress' });
  await report(w, w.tickets[1], { at: T0 - 5 * MIN, state: 'progress' });
  const handed = await report(w, w.tickets[2], { at: T0 - 60 * MIN, state: 'ready', summary: 'all tests pass; landed on main' });
  assert.equal(handed.unverified_ready, true, 'the fabricated hand-in shape');
  const { router, clock } = makeRouter(w);
  const tick = tickFor(w, { clock, router });
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 });
  const rows = ledgerRows(w);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].next_retry_at_ms, rows[0].created_at_ms, 'a push row is due now');
  assert.equal(rows[0].payload.reason, 'needs_em');
  assert.equal(rows[0].payload.needs_em_count, 1);
  const needing = rows[0].payload.lanes.filter((row) => row.needs_em);
  assert.deepEqual(needing.map((row) => row.slug), [w.tickets[2].slug], 'the payload names the affected lane');
  assert.equal(needing[0].reason, 'unverified_ready');
  assert.equal(rows[0].payload.lanes.length, 3, 'and it still carries every other open lane');
  // A second pass over the same fixture writes a SECOND row (one per tick) — never a re-send of the
  // first, and never an alert kind.
  clock.t += 15 * MIN;
  await tick.tickOnce();
  assert.equal(ledgerRows(w).length, 2);
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM program_events WHERE kind = 'watchdog.alert'").get().n, 0,
    'the ledger replaces the retirement-era alert rows: it does not add to them');
});

test('a settled wait with no report is the ledger\'s reason, and never a second alert', async () => {
  const w = world({ laneCount: 1 });
  const lane = w.tickets[0];
  // The lane waits on landing job job_1 and reports it.
  w.mutate('programLaneUpdate', {
    ticketId: lane.ticketId, waitingOnJson: JSON.stringify({ kind: 'landing_job', id: 'job_1' }), updatedAt: iso(T0 - 40 * MIN),
  });
  await report(w, lane, { at: T0 - 40 * MIN, state: 'waiting', waitingOn: { kind: 'landing_job', id: 'job_1' } });
  const job = { state: 'landed', branch: 'main', timestamps: { landed: iso(T0 - 30 * MIN) } };
  const { router, clock } = makeRouter(w);
  const tick = createProgressLedgerTick({
    db: () => w.db, router, now: () => clock.t, env: {}, readLandingJob: () => job, silenceReaders: null,
  });
  await tick.tickOnce();
  const rows = ledgerRows(w);
  assert.equal(rows[0].payload.lanes[0].reason, 'wait_resolved_no_report');
  assert.equal(rows[0].payload.lanes[0].since, iso(T0 - 30 * MIN));
});

test('a review that never finishes surfaces as review_stuck — 61 min yes, 59 min no', async () => {
  const w = world({ laneCount: 1, laneClass: 'risky' });
  const lane = w.tickets[0];
  const handed = await verifiedReady(w, lane, { at: T0 - 90 * MIN });
  assert.equal(handed.unverified_ready, false, 'the lane named a landing job, so that is not the reason');
  writeReview(w, lane, { verdict: 'unknown', findings: [], at: iso(T0 - 61 * MIN), worker_ctm_session_id: 'sess-review', report_id: '1' });

  const { router, clock } = makeRouter(w);
  const tick = tickFor(w, { clock, router, readLandingJob: readQueuedJob });
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 }, 'the review is over the line: a push');
  const stuck = ledgerRows(w)[0].payload.lanes[0];
  assert.equal(stuck.reason, 'review_stuck');
  assert.equal(stuck.needs_em, true);
  assert.equal(stuck.since, iso(T0 - 61 * MIN), 'the fact ages from the RECORD\'s own dispatch stamp');

  // The same fixture 2 min later is still inside the line — the boundary is the record's own age, not
  // "a review exists".
  writeReview(w, lane, { verdict: 'unknown', findings: [], at: iso(T0 - 59 * MIN), worker_ctm_session_id: 'sess-review', report_id: '1' });
  clock.t += MIN;
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 });
  const open = ledgerRows(w)[1].payload.lanes[0];
  // The lane is still `ready_open` — the ordinary reason for a hand-in sitting open — so the ONLY thing
  // the threshold changes is which of the two the EM reads.
  assert.equal(open.reason, 'ready_open', 'inside the window the lane is the ordinary open ready it was');
});

test('only a risky|design lane with an UN-SETTLED review record gets review_stuck', async () => {
  const cases = [
    { label: 'risky, review unknown', laneClass: 'risky', verdict: 'unknown', expected: 'review_stuck' },
    { label: 'design, review unknown', laneClass: 'design', verdict: 'unknown', expected: 'review_stuck' },
    { label: 'implementation lane', laneClass: 'implementation', verdict: 'unknown', expected: 'ready_open' },
    { label: 'risky, verdict pass', laneClass: 'risky', verdict: 'pass', expected: 'ready_open' },
    { label: 'risky, verdict concerns', laneClass: 'risky', verdict: 'concerns', expected: 'ready_open' },
    { label: 'risky, verdict fail', laneClass: 'risky', verdict: 'fail', expected: 'ready_open' },
  ];
  for (const item of cases) {
    const w = world({ laneCount: 1, laneClass: item.laneClass });
    const lane = w.tickets[0];
    await verifiedReady(w, lane, { at: T0 - 90 * MIN });
    writeReview(w, lane, { verdict: item.verdict, findings: [], at: iso(T0 - 61 * MIN), worker_ctm_session_id: 'sess-review', report_id: '1' });
    const { router, clock } = makeRouter(w);
    await tickFor(w, { clock, router, readLandingJob: readQueuedJob }).tickOnce();
    const row = ledgerRows(w)[0].payload.lanes[0];
    assert.equal(row.reason, item.expected, `${item.label}: ${item.expected}`);
    assert.equal(row.needs_em, true, `${item.label}: a ready lane is the EM's business either way`);
  }
  // A lane that has not handed in has no review to age: the fact is gated on the NEWEST report.
  const w = world({ laneCount: 1, laneClass: 'risky' });
  await report(w, w.tickets[0], { at: T0 - 90 * MIN, state: 'progress' });
  writeReview(w, w.tickets[0], { verdict: 'unknown', findings: [], at: iso(T0 - 61 * MIN), worker_ctm_session_id: 'sess-review', report_id: '1' });
  const { router, clock } = makeRouter(w);
  await tickFor(w, { clock, router, readLandingJob: readQueuedJob }).tickOnce();
  assert.equal(ledgerRows(w)[0].payload.lanes[0].reason, null, 'a progress report is not a hand-in');
  // No review record at all: nothing to age either.
  const bare = world({ laneCount: 1, laneClass: 'risky' });
  await verifiedReady(bare, bare.tickets[0], { at: T0 - 90 * MIN });
  const bareTick = makeRouter(bare);
  await tickFor(bare, { ...bareTick, readLandingJob: readQueuedJob }).tickOnce();
  assert.equal(ledgerRows(bare)[0].payload.lanes[0].reason, 'ready_open');
});

test('reviewStuckSince is the one ageing rule, and it is pure', () => {
  assert.equal(REVIEW_STUCK_MS, 3_600_000);
  const dispatched = iso(T0 - 61 * MIN);
  assert.equal(reviewStuckSince({ at: dispatched }, T0), dispatched);
  assert.equal(reviewStuckSince({ at: iso(T0 - 60 * MIN) }, T0), null, 'exactly one hour is not "more than"');
  assert.equal(reviewStuckSince({ at: iso(T0 - 59 * MIN) }, T0), null);
  assert.equal(reviewStuckSince(null, T0), null);
  assert.equal(reviewStuckSince({}, T0), null, 'no stamp, nothing to age');
  assert.equal(reviewStuckSince({ at: 'not a date' }, T0), null);
  // The ledger reads it through the fact, so the threshold is provable without a database.
  assert.equal(ledgerRowFor({ ticketId: 'tk_1', slug: 'l', stallCount: 0 }, [{ at: iso(T0 - 90 * MIN), state: 'ready' }],
    { review_stuck: { at: iso(T0 - 90 * MIN) } }, T0).reason, 'review_stuck');
  assert.equal(ledgerRowFor({ ticketId: 'tk_1', slug: 'l', stallCount: 0 }, [{ at: iso(T0 - 90 * MIN), state: 'ready' }],
    { review_stuck: { at: iso(T0 - 5 * MIN) } }, T0).reason, 'ready_open');
});

test('`progressing` reads the activity stamp, not just the report cadence', async () => {
  const w = world({ laneCount: 1 });
  const lane = w.tickets[0];
  await report(w, lane, { at: T0 - 40 * MIN, state: 'progress' }); // the last report is old…
  const { router, clock } = makeRouter(w);
  // …but the session is moving NOW: the silence reader (the same one the stall counter measures) says so.
  const tick = createProgressLedgerTick({
    db: () => w.db, router, now: () => clock.t, env: {}, readLandingJob: null, silenceReaders: null,
    activityMsFor: () => T0 - MIN,
  });
  await tick.tickOnce();
  const aLane = (db) => w.db.prepare("SELECT payload_json FROM program_events WHERE kind = 'program.ledger' ORDER BY id DESC LIMIT 1").get();
  assert.equal(JSON.parse(aLane(w.db).payload_json).lanes[0].progressing, true,
    'a lane whose session moved inside the tick window is progressing');
  // With no reader at all the report cadence is the only evidence, and this lane is stale on both.
  assert.deepEqual(await createProgressLedgerTick({ db: () => w.db, router, now: () => clock.t, env: {} }).tickOnce(),
    { programs: 1, rows: 1, pushes: 0 });
  assert.equal(JSON.parse(aLane(w.db).payload_json).lanes[0].progressing, false);
});

// --- the tick never moves a lane --------------------------------------------------------------------

test('no tick parks, ends, re-models or resumes a lane', async () => {
  const w = world({ laneCount: 2 });
  const before = w.tickets.map((lane) => laneRow(w, lane.ticketId));
  await report(w, w.tickets[0], { at: T0 - 60 * MIN, state: 'ready', summary: 'handed in' });
  const { router, clock } = makeRouter(w);
  const tick = tickFor(w, { clock, router });
  await tick.tickOnce();
  clock.t += 15 * MIN;
  await tick.tickOnce();
  for (const [index, lane] of w.tickets.entries()) {
    const after = laneRow(w, lane.ticketId);
    assert.equal(after.ended_json, null, `${lane.slug}: the tick never ends a lane`);
    assert.equal(after.model_choice_json, before[index].model_choice_json, `${lane.slug}: never re-models`);
    assert.equal(after.stall_count, before[index].stall_count, `${lane.slug}: never counts a stall itself`);
    assert.equal(after.waiting_on_json, before[index].waiting_on_json, `${lane.slug}: never resolves a wait`);
  }
});

// --- the "progress never wakes" golden --------------------------------------------------------------

test('a stage-preserving progress report still wakes nobody, ledger or not', async () => {
  const w = world({ laneCount: 1 });
  const { router } = makeRouter(w);
  const ids = await router.onReport({
    programId: w.programId, ticketId: w.tickets[0].ticketId,
    before: { stage: 'working' }, after: { stage: 'working' },
  });
  assert.deepEqual(ids, [], 'the golden: a progress report that leaves the stage alone enqueues nothing');
});

// --- the amplification bound, measured --------------------------------------------------------------

test('20 lanes needing the EM over 100 ticks produce exactly 100 rows, 5 of them pushes — and the five-per-event counterfactual is larger', async () => {
  const TICKS = 100;
  const w = world({ laneCount: 20 });
  for (const lane of w.tickets) {
    // Every lane hands in a `ready` with nothing checkable: the unverifiable shape, so all 20 need the EM.
    await report(w, lane, { at: T0 - 60 * MIN, state: 'ready', summary: 'all tests pass; landed on main' });
  }
  const { router, clock } = makeRouter(w);
  const tick = tickFor(w, { clock, router });
  for (let index = 0; index < TICKS; index += 1) {
    const summary = await tick.tickOnce();
    // Exactly ONE row per tick, whatever the lanes; `pushes` counts only the rows whose
    // reason is `needs_em`, so it is 1 on a ladder step and 0 between them.
    assert.equal(summary.programs, 1, `tick ${index}: one program`);
    assert.equal(summary.rows, 1, `tick ${index}: exactly one row`);
    assert.ok(summary.pushes === 0 || summary.pushes === 1, `tick ${index}: at most one push`);
    clock.t += 15 * MIN;
  }
  const rows = ledgerRows(w);
  assert.equal(rows.length, TICKS, 'exactly one program.ledger row per tick, never two');
  const byTick = new Map();
  for (const row of rows) byTick.set(row.created_at_ms, (byTick.get(row.created_at_ms) || 0) + 1);
  assert.equal([...byTick.values()].every((count) => count === 1), true, 'never two rows in one tick');
  for (const row of rows) {
    assert.equal(row.payload.needs_em_count, 20, 'every row still names all 20 needs-EM lanes');
    assert.equal(row.payload.lanes.length, 20);
  }
  // The SAME unchanged fact, ticked every 15 min for 25 h, is pushed on the
  // owner-question ladder only — 0 m, 30 m, 2 h, 6 h, 24 h — and rides the rest of the time.
  const pushes = rows.filter((row) => row.payload.reason === 'needs_em');
  // The ladder, MEASURED over the run: steps at 0 m, 30 m, 2 h, 6 h, 24 h — and then once more at
  // 24 h 30 m, because the history read covers the LAST 24 H: at 24 h 00 m the window still holds the
  // t=0 push, at 24 h 30 m it does not, so the age is re-measured from the 30 m push and the 24 h step
  // fires again. Two pushes in two days, not 96 in one.
  assert.deepEqual(pushes.map((row) => Math.round((row.created_at_ms - T0) / (15 * MIN))),
    [0, 2, 8, 24, 96, 98], 'the ladder steps inside the 25 h run');
  assert.ok(pushes.length <= REMIND_MAX, `the bound: ${pushes.length} pushes ≤ REMIND_MAX = ${REMIND_MAX}`);
  // The acceptance shape, on this fixture: at most 3 pushes of one key per 6 h.
  const perSixHours = new Map();
  for (const row of pushes) {
    const bucket = Math.floor((row.created_at_ms - T0) / (6 * 3600e3));
    perSixHours.set(bucket, (perSixHours.get(bucket) || 0) + 1);
  }
  assert.equal([...perSixHours.values()].every((count) => count <= 3), true, '≤ 3 pushes per key per 6 h');
  assert.equal(pushes.every((row) => row.next_retry_at_ms === row.created_at_ms), true, 'each push is due now');
  const known = rows.filter((row) => row.payload.reason === 'needs_em_known');
  assert.equal(known.length, TICKS - pushes.length, 'every other tick is the known form of the same fact');
  assert.equal(known.every((row) => row.next_retry_at_ms - row.created_at_ms === RIDE_HOLD_MS), true,
    'a known-form row is a ride: 24 h out, nothing woken');

  // THE COUNTERFACTUAL, on the same fixture: the five retired reasons written per EVENT (the
  // "flip the five RIDE rows to push" alternative) — one row per lane per kind per tick.
  const counter = world({ laneCount: 20 });
  const counterRouter = makeRouter(counter, { env: { CTM_PROGRAM_LEDGER: '0' } });
  const kinds = [
    { type: 'stall', stall_count: 3, idle_ms: 60 * MIN },
    { type: 'wait_resolved_no_report', job_id: 'job_1', settled_at: iso(T0) },
    { type: 'idle_done', idle_ms: 90 * MIN },
    { type: 'unacted_lane_message', event_id: 7, alert: 'lane x has not acted' },
    { type: 'lane_ready_open', report_at: iso(T0) },
  ];
  for (let index = 0; index < TICKS; index += 1) {
    for (const lane of counter.tickets) {
      for (const alert of kinds) {
        // eslint-disable-next-line no-await-in-loop
        await counterRouter.router.onWatchdogAlert({ programId: counter.programId, alert });
      }
    }
    counterRouter.clock.t += 15 * MIN;
  }
  const counterfactual = counter.db.prepare("SELECT count(*) AS n FROM program_events WHERE kind = 'watchdog.alert'").get().n;
  console.log(`[ledger] pushes=${rows.length} vs five-per-event counterfactual=${counterfactual}`);
  assert.equal(counterfactual, TICKS * 20 * kinds.length, 'the counterfactual counts every event');
  assert.ok(rows.length < counterfactual, `the bound: ${rows.length} ledger rows must be fewer than ${counterfactual}`);
});

// --- the fact key and the reminder ladder --------------------------------

/** The unverifiable `ready` shape: a lane that needs the EM and stays that way. */
async function stuckReady(w, lane, { at }) {
  return report(w, lane, { at, state: 'ready', summary: 'all tests pass; landed on main' });
}

test('ledgerDueKeys is the owner-question ladder, bounded by REMIND_MAX', () => {
  const key = 'tk_1|unverified_ready|2026-11-16T11:00:00.000Z';
  // The ladder is the owner-question one — never a second constant — and it is the REAL one.
  assert.deepEqual([...REMIND_AGES_MS], [30 * MIN, 2 * 3600e3, 6 * 3600e3, 24 * 3600e3]);
  assert.equal(REMIND_MAX, 8);
  // A key no push has ever carried is due AT ONCE.
  assert.deepEqual(ledgerDueKeys([key], [], T0), { due: [key], known: [] });
  const pushedAt = (atMs) => ({ atMs, keys: [key] });
  // One push at t: step 1 (30 m) is the next reminder — 15 m is inside it, 30 m is not.
  const one = [pushedAt(T0)];
  assert.deepEqual(ledgerDueKeys([key], one, T0 + 15 * MIN), { due: [], known: [key] });
  assert.deepEqual(ledgerDueKeys([key], one, T0 + 30 * MIN), { due: [key], known: [] });
  // Two pushes (t, t+30 m): step 2 (2 h) is next — 45 m is inside it, 2 h is not.
  const two = [pushedAt(T0), pushedAt(T0 + 30 * MIN)];
  assert.deepEqual(ledgerDueKeys([key], two, T0 + 45 * MIN), { due: [], known: [key] });
  assert.deepEqual(ledgerDueKeys([key], two, T0 + 2 * 3600e3), { due: [key], known: [] });
  // Steps 3 and 4 come off the FIRST push, not off the previous reminder.
  const three = [pushedAt(T0), pushedAt(T0 + 30 * MIN), pushedAt(T0 + 2 * 3600e3)];
  assert.deepEqual(ledgerDueKeys([key], three, T0 + 6 * 3600e3), { due: [key], known: [] });
  const four = [...three, pushedAt(T0 + 6 * 3600e3)];
  assert.deepEqual(ledgerDueKeys([key], four, T0 + 24 * 3600e3), { due: [key], known: [] });
  // Past the four table entries the step is "+24 h", exactly as owner-questions.js#remindAgeMs extends.
  const five = [...four, pushedAt(T0 + 24 * 3600e3)];
  assert.deepEqual(ledgerDueKeys([key], five, T0 + 47 * 3600e3), { due: [], known: [key] });
  assert.deepEqual(ledgerDueKeys([key], five, T0 + 48 * 3600e3), { due: [key], known: [] });
  // REMIND_MAX pushes: never due again, however long the EM defers.
  const maxed = Array.from({ length: REMIND_MAX }, (_, index) => pushedAt(T0 + index * 30 * MIN));
  assert.deepEqual(ledgerDueKeys([key], maxed, T0 + 30 * 24 * 3600e3), { due: [], known: [key] });
  // The history may arrive in any order (the read is a SELECT) and the ladder is injectable.
  assert.deepEqual(ledgerDueKeys([key], [pushedAt(T0 + 30 * MIN), pushedAt(T0)], T0 + 15 * MIN), { due: [], known: [key] });
  assert.deepEqual(ledgerDueKeys([key], one, T0 + 5 * MIN, { remindAgesMs: [5 * MIN], remindMax: 2 }).due, [key]);
  assert.deepEqual(ledgerDueKeys(undefined, undefined, T0), { due: [], known: [] });
});

test('the fact key is ticket_id|reason|since, and a changed since is a NEW fact', () => {
  const rows = [
    { ticket_id: 'tk_2', reason: 'silent', since: '2026-11-16T13:00:00.000Z', needs_em: true },
    { ticket_id: 'tk_1', reason: 'unverified_ready', since: null, needs_em: true },
    { ticket_id: 'tk_3', reason: 'stalled', since: '2026-11-16T13:00:00.000Z', needs_em: false },
  ];
  // Only the lanes that need the EM have a key — the quiet rows are not this tick's business.
  assert.deepEqual(ledgerFactKeys(rows), ['tk_1|unverified_ready|', 'tk_2|silent|2026-11-16T13:00:00.000Z']);
  assert.deepEqual(ledgerFactKeys(undefined), []);
  assert.deepEqual(ledgerFactKeys([{ ticket_id: 'tk_4', reason: 'silent', since: 'S1', needs_em: true }]), ['tk_4|silent|S1']);
  // A re-arisen fact — a new report, a new episode — is a NEW key: due at once, whatever the old one did.
  const first = 'tk_4|silent|S1';
  const second = 'tk_4|silent|S2';
  assert.deepEqual(ledgerDueKeys([first, second], [{ atMs: T0, keys: [first] }], T0), { due: [second], known: [first] });
  // The same lane with the SAME fact is unchanged: it is the identity the durable history needs.
  assert.equal(ledgerFactKeys([{ ticket_id: 'tk_4', reason: 'silent', since: 'S1', needs_em: true }])[0], first);
});

test('the same needs-EM lane pushes once, then rides as needs_em_known, then reminds', async () => {
  const w = world({ laneCount: 1 });
  await stuckReady(w, w.tickets[0], { at: T0 - 60 * MIN });
  const { router, clock } = makeRouter(w);
  const tick = tickFor(w, { clock, router });
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 }, 'the first tick is the wake');
  const first = ledgerRows(w)[0];
  assert.equal(first.payload.reason, 'needs_em');
  assert.equal(first.next_retry_at_ms, first.created_at_ms, 'a push, due now');
  // The SAME fact, one tick later: the row is still written (one per tick) but it rides.
  clock.t += 15 * MIN;
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 0 }, 'an unchanged fact does not wake');
  const second = ledgerRows(w)[1];
  assert.equal(second.payload.reason, 'needs_em_known');
  assert.equal(second.payload.needs_em_count, 1, 'the lane still needs the EM — it is the ROW that changed');
  assert.equal(second.next_retry_at_ms - second.created_at_ms, RIDE_HOLD_MS, 'a ride row: 24 h out');
  // The verdict is the registry's, and it is `ride`.
  assert.equal(verdictFor('program.ledger', { reason: 'needs_em_known' }), 'ride');
  assert.equal(keyFor('program.ledger', { reason: 'needs_em_known' }), 'program.ledger:needs_em_known');
  // The ladder, on the same fixture: 30 m, then 2 h.
  clock.t = T0 + 30 * MIN;
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 }, 'the 30 m reminder');
  assert.equal(ledgerRows(w)[2].payload.reason, 'needs_em');
  clock.t = T0 + 45 * MIN;
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 0 }, 'inside step 2');
  clock.t = T0 + 2 * 3600e3;
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 }, 'the 2 h reminder');
  assert.equal(ledgerRows(w)[4].payload.reason, 'needs_em');
});

test('a second lane with a NEW fact pushes that tick, and the payload names both lanes', async () => {
  const w = world({ laneCount: 2 });
  await stuckReady(w, w.tickets[0], { at: T0 - 60 * MIN });
  const { router, clock } = makeRouter(w);
  const tick = tickFor(w, { clock, router });
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 });
  clock.t += 15 * MIN;
  await tick.tickOnce();
  assert.equal(ledgerRows(w)[1].payload.reason, 'needs_em_known', 'lane 1 is known inside its ladder');
  // Lane 2 hands in its own unverifiable ready: a NEW key, so THIS tick pushes — carrying both lanes.
  await stuckReady(w, w.tickets[1], { at: T0 + 15 * MIN });
  clock.t += 15 * MIN;
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 });
  const row = ledgerRows(w)[2];
  assert.equal(row.payload.reason, 'needs_em');
  assert.equal(row.payload.needs_em_count, 2);
  assert.deepEqual(row.payload.lanes.filter((lane) => lane.needs_em).map((lane) => lane.slug).sort(),
    [w.tickets[0].slug, w.tickets[1].slug].sort(), 'one wake carries both lanes');
});

test('a restart re-pushes nothing — the history is the program\'s own durable rows', async () => {
  const w = world({ laneCount: 1 });
  await stuckReady(w, w.tickets[0], { at: T0 - 60 * MIN });
  const clock = { t: T0 };
  const firstProcess = makeRouter(w, { clock });
  await tickFor(w, { clock, router: firstProcess.router }).tickOnce();
  assert.equal(ledgerRows(w)[0].payload.reason, 'needs_em');
  // A NEW process over the SAME database: a fresh router and a fresh tick, nothing carried in memory.
  clock.t += 15 * MIN;
  const secondProcess = makeRouter(w, { clock });
  assert.deepEqual(await tickFor(w, { clock, router: secondProcess.router }).tickOnce(),
    { programs: 1, rows: 1, pushes: 0 }, 'the restarted tick knows what was already pushed');
  assert.equal(ledgerRows(w)[1].payload.reason, 'needs_em_known');
  // …and the read really is the durable rows, mapped to their fact keys.
  const pushes = readLedgerPushes(w.db, w.programId, T0 - 86_400_000);
  assert.equal(pushes.length, 1, 'one PUSHED row so far');
  assert.deepEqual(pushes[0].keys, [`${w.tickets[0].ticketId}|unverified_ready|${iso(T0 - 60 * MIN)}`]);
  assert.equal(pushes[0].atMs, T0);
  // A quiet row and a needs_em_known row are NOT history: only a push told the EM anything.
  assert.equal(readLedgerPushes(w.db, w.programId, T0 - 86_400_000).length, 1);
});

test('CTM_WAKE_BUDGET=0 keeps today\'s behaviour — every ledger row is a push', async () => {
  const w = world({ laneCount: 1 });
  await stuckReady(w, w.tickets[0], { at: T0 - 60 * MIN });
  const { router, clock } = makeRouter(w, { env: { CTM_WAKE_BUDGET: '0' } });
  const tick = tickFor(w, { clock, router, env: { CTM_WAKE_BUDGET: '0' } });
  for (let index = 0; index < 4; index += 1) {
    // The tick still CHOOSES the ladder reason; the DOOR writes it due now because the flag is off
    // (events.js#enqueue: `wakeBudgetEnabled(deps.env) ? verdictFor(...) : 'push'`).
    // eslint-disable-next-line no-await-in-loop
    await tick.tickOnce();
    clock.t += 15 * MIN;
  }
  const rows = ledgerRows(w);
  assert.deepEqual(rows.map((row) => row.payload.reason),
    ['needs_em', 'needs_em_known', 'needs_em', 'needs_em_known'], 'the reasons are still the ladder\'s');
  assert.equal(rows.every((row) => row.next_retry_at_ms === row.created_at_ms), true,
    'needs_em_known included: no hold, no ride — every row is delivered now, the pre-ledger behaviour');
  assert.equal(rows.length, 4, 'and every tick still writes its one row');
  // The counterfactual, on the same fixture: with the budget ON the same four ticks write only two
  // due-now rows — the flag is the whole difference.
  const on = world({ laneCount: 1 });
  await stuckReady(on, on.tickets[0], { at: T0 - 60 * MIN });
  const onRun = makeRouter(on);
  const onTick = tickFor(on, { clock: onRun.clock, router: onRun.router });
  for (let index = 0; index < 4; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await onTick.tickOnce();
    onRun.clock.t += 15 * MIN;
  }
  assert.equal(ledgerRows(on).filter((row) => row.next_retry_at_ms === row.created_at_ms).length, 2,
    'with the wake budget on: the first push and the 30 m reminder, and nothing else');
});

test('an unreadable history REPORTS and reads as empty, so the tick pushes — never to silence', async (t) => {
  const w = world({ laneCount: 1 });
  await stuckReady(w, w.tickets[0], { at: T0 - 60 * MIN });
  const logged = [];
  const original = console.error;
  console.error = (...args) => { logged.push(args.map(String).join(' ')); };
  t.after(() => { console.error = original; });
  // A handle that can answer every OTHER read but not the ledger history query.
  const brokenHistory = {
    prepare: (sql) => {
      if (String(sql).includes('json_extract(payload_json')) throw new Error('database is locked');
      return w.db.prepare(sql);
    },
  };
  assert.deepEqual(readLedgerPushes(brokenHistory, w.programId, T0 - 86_400_000), [], 'the read answers empty');
  assert.equal(logged.length, 1, 'and it REPORTS');
  assert.match(logged[0], /push history unreadable/);
  assert.match(logged[0], /database is locked/);
  // The tick over the same broken handle: history reads empty ⇒ the key is due ⇒ it PUSHES.
  const { router, clock } = makeRouter(w);
  const tick = createProgressLedgerTick({ db: () => brokenHistory, router, now: () => clock.t, env: {} });
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 }, 'fail open to the wake');
  assert.equal(ledgerRows(w)[0].payload.reason, 'needs_em');
  assert.equal(logged.length, 2, 'the tick\'s own read reported too');
});

test('a 24 h simulated ledger — the stuck fact pushes on the ladder, every flap at once, and a restart re-pushes nothing', async () => {
  const TICKS = 96;          // 24 h at the 15-min tick
  const FLAP_EVERY = 8;      // the flapping lane gets a new episode `since` every 2 h
  const RESTART_TICK = 28;   // hour 7: a new process over the same database
  const w = world({ laneCount: 2 });
  const stuck = w.tickets[0];
  const flap = w.tickets[1];
  // Lane 1: ONE unverifiable `ready`, never re-reported.
  await stuckReady(w, stuck, { at: T0 - 30 * MIN });
  // Lane 2: a `progress` report (so the stage is `working`) and a silence episode whose `since` jumps
  // every 2 h. The episode is aged 20 min behind the tick that sees it, so the escalate branch is
  // reached at once — the cheapest faithful stand-in for a lane that keeps re-silencing.
  await report(w, flap, { at: T0 - 30 * MIN, state: 'progress' });
  let flapSince = T0 - 20 * MIN;
  const silenceReaders = {
    agentActivityMsFor: (sessionId) => (String(sessionId) === flap.sessionId ? flapSince : null),
    lastLaneSilenceAtMs: (db, ticketId, kind) => (String(ticketId) === flap.ticketId && kind === 'nudge' ? flapSince + 1 : null),
  };
  const clock = { t: T0 };
  const tickForClock = (router) => createProgressLedgerTick({
    db: () => w.db, router, now: () => clock.t, env: {}, readLandingJob: null, silenceReaders,
  });
  let router = makeRouter(w, { clock }).router;
  let tick = tickForClock(router);
  const flapTicks = [];
  const flapSinceByTick = new Map();
  for (let index = 0; index < TICKS; index += 1) {
    if (index === RESTART_TICK) {
      // THE RESTART: a brand-new router and tick over the SAME database — nothing survives in memory.
      router = makeRouter(w, { clock }).router;
      tick = tickForClock(router);
    }
    if (index % FLAP_EVERY === 0) {
      flapSince = clock.t - 20 * MIN;   // a NEW episode: a NEW fact key, so this tick must push
      flapTicks.push(index);
    }
    flapSinceByTick.set(index, flapSince);
    // eslint-disable-next-line no-await-in-loop
    await tick.tickOnce();
    clock.t += 15 * MIN;
  }

  const rows = ledgerRows(w);
  assert.equal(rows.length, TICKS, 'exactly one program.ledger row per tick, restart or not');
  const stuckKey = `${stuck.ticketId}|unverified_ready|${iso(T0 - 30 * MIN)}`;
  assert.equal(rows.every((row) => ledgerFactKeys(row.payload.lanes).includes(stuckKey)), true,
    'the stuck lane needs the EM on every single tick');
  assert.equal(rows.filter((row) => row.payload.reason === 'quiet').length, 0, 'neither lane ever goes quiet');

  // 1. The stuck key is pushed on the LADDER only. The replay is stateless — it re-derives each tick's
  // due set from the durable rows alone — so a memory the restart might have carried would show up
  // as a mismatch.
  const history = [];
  const stuckPushTicks = [];
  for (const [index, row] of rows.entries()) {
    const keys = ledgerFactKeys(row.payload.lanes);
    const atMs = row.created_at_ms;
    // The tick's own read: the last 24 h of pushed rows, so the replay ages a key against the
    // same window the production read uses.
    const window = history.filter((push) => push.atMs >= atMs - 86_400_000);
    const { due } = ledgerDueKeys(keys, window, atMs);
    if (row.payload.reason === 'needs_em') {
      assert.ok(due.length > 0, `tick ${index}: a push means some key was due`);
      history.push({ atMs, keys });
    } else {
      assert.equal(row.payload.reason, 'needs_em_known', `tick ${index}: the only non-push form is the known one`);
      assert.equal(due.length, 0, `tick ${index}: a ride means nothing was due`);
    }
    if (due.includes(stuckKey)) stuckPushTicks.push(index);
  }
  // The stuck key's own pushes — the ladder, and nothing else. Its first push is tick 0; the 30 m step
  // is tick 2 and the 2 h step is tick 8; the 6 h step (tick 24) never arrives because the flapping
  // lane's pushes at ticks 8 and 16 are ROWS THAT CARRY THE STUCK KEY TOO (one wake names every
  // affected lane), and the ladder counts a push carrying the key. A busier program therefore reminds
  // LESS, never more — the intended direction. (The 24 h step is past the 96-tick window.)
  assert.deepEqual(stuckPushTicks, [0, 2, 8], 'the ladder steps inside 24 h: 0 m, 30 m, 2 h');
  assert.ok(stuckPushTicks.length <= 5, `the ladder bounds pushes inside 24 h to ${stuckPushTicks.length}`);

  // 2. Every flap pushes AT ONCE: the row on a flap tick is a push and carries the new `since`.
  for (const index of flapTicks) {
    assert.equal(rows[index].payload.reason, 'needs_em', `flap at tick ${index} pushes immediately`);
    const lane = rows[index].payload.lanes.find((row) => row.ticket_id === flap.ticketId);
    assert.equal(lane.reason, 'silent');
    assert.equal(lane.since, iso(flapSinceByTick.get(index)), `tick ${index}: the new episode is the fact`);
  }

  // 3. The restart re-pushes nothing: the tick it creates reads the same durable history, so the
  //    stuck key is still not due and the row is the KNOWN form of the fact it already has.
  assert.equal(RESTART_TICK % FLAP_EVERY !== 0, true, 'the restart does not land on a flap');
  assert.equal(rows[RESTART_TICK].payload.reason, 'needs_em_known', 'a fresh process re-pushes nothing');
  assert.equal(stuckPushTicks.includes(RESTART_TICK), false);
  assert.equal(stuckPushTicks.filter((index) => index > RESTART_TICK).length, 0,
    'and no stuck push happens after the restart inside the 24 h window');
});

// --- the loop and the flag-off path ------------------------------------------------------------------

test('the loop is unref\'d and stoppable, and the flag off is a silent no-op (the counter-case)', async () => {
  const w = world({ laneCount: 1 });
  await report(w, w.tickets[0], { at: T0 - 60 * MIN, state: 'ready', summary: 'handed in' });
  const { router, clock } = makeRouter(w);
  const off = createProgressLedgerTick({ db: () => w.db, router, now: () => clock.t, env: { CTM_PROGRAM_LEDGER: '0' } });
  assert.deepEqual(await off.tickOnce(), { programs: 0, rows: 0, pushes: 0 }, 'flag off: nothing is even read');
  assert.equal(ledgerRows(w).length, 0);
  const stop = startProgressLedgerLoop({ tickOnce: async () => ({}) }, () => {});
  assert.equal(typeof stop, 'function');
  stop();
});

test('a program with no open lane, or no EM, writes nothing', async () => {
  const w = world({ laneCount: 0 });
  const { router, clock } = makeRouter(w);
  assert.deepEqual(await tickFor(w, { clock, router }).tickOnce(), { programs: 1, rows: 0, pushes: 0 });
  const ended = world({ laneCount: 1 });
  ended.mutate('programLaneUpdate', {
    ticketId: ended.tickets[0].ticketId, endedJson: JSON.stringify({ at: iso(T0), by: 'em', outcome: 'stopped' }), updatedAt: iso(T0),
  });
  const endedRouter = makeRouter(ended);
  assert.deepEqual(await tickFor(ended, endedRouter).tickOnce(), { programs: 1, rows: 0, pushes: 0 },
    'an ended lane has no progress to report');
});

// =============================================================================================
// The tick RE-DERIVES unverified_ready, it does not trust the stored column
// =============================================================================================

test('the tick re-derives unverified_ready — the stored flag falls the moment the named job lands', async () => {
  const w = world({ laneCount: 1 });
  const lane = w.tickets[0];
  // The report row is written while the queue still calls the job QUEUED: the STORED column is 1 and
  // stays 1 (program_reports.unverified_ready is never revised).
  const handed = await recordReport(
    { ctmSessionId: lane.sessionId, state: 'ready', summary: 'handed in', question: null, landing_job_id: 'job_1' },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0 - 5 * MIN), evidenceReaders: { readLandingJob: readQueuedJob } },
  );
  assert.equal(handed.unverified_ready, true, 'a queued job is not a landed one, so the row records 1');

  // Tick 1: the reader still answers queued — the lane needs the EM for exactly that reason.
  const first = makeRouter(w);
  await tickFor(w, { ...first, readLandingJob: readQueuedJob }).tickOnce();
  const flagged = ledgerRows(w)[0].payload.lanes[0];
  assert.equal(flagged.reason, 'unverified_ready', 'nothing the lane named has landed');
  assert.equal(flagged.needs_em, true);

  // Tick 2: the SAME lane row and the SAME stored column — only the queue moved. The flag no longer
  // stands, so the reason is the ordinary open ready, not `unverified_ready`.
  const second = makeRouter(w);
  await tickFor(w, { ...second, readLandingJob: readLandedJob }).tickOnce();
  const cleared = ledgerRows(w)[1].payload.lanes[0];
  assert.equal(cleared.reason, 'ready_open', 'once the job lands the stored flag no longer stands');
  assert.notEqual(cleared.reason, 'unverified_ready');
});

// =============================================================================================
// The tick re-derives from the ONE job the RECORD picks, never from
// every landingJobId the lane's last reports happen to name
// =============================================================================================

test('an OLDER landed job does not clear the flag the newest `ready` still carries', async () => {
  const w = world({ laneCount: 1 });
  const lane = w.tickets[0];
  // job_A (an OLDER report) has landed; job_B (the newest `ready`) has not. collectLaneJobs gathers
  // both, which is why the first cut cleared the flag on job_A alone.
  const reader = (id, _lane) => ({ id, state: String(id) === 'job_A' ? 'landed' : 'queued', branch: 'main' });
  await recordReport(
    { ctmSessionId: lane.sessionId, state: 'progress', summary: 'working', question: null, landing_job_id: 'job_A' },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0 - 40 * MIN) },
  );
  const handed = await recordReport(
    { ctmSessionId: lane.sessionId, state: 'ready', summary: 'handed in', question: null, landing_job_id: 'job_B' },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0 - 5 * MIN), evidenceReaders: { readLandingJob: reader } },
  );
  assert.equal(handed.unverified_ready, true, 'job_B has not landed, so the report row records 1');

  // The record picks ONE job — the newest report's job_B — and it has not landed.
  const row = getLane(w.db, lane.ticketId);
  const reports = latestReports(w.db, lane.ticketId, 5);
  assert.equal(unverifiedReadyNow(true, row, reports, reader), true,
    'an older landed job must NOT clear the flag');

  // The tick agrees: `unverified_ready` outranks every other reason, so the row is deterministic.
  const { router, clock } = makeRouter(w);
  await tickFor(w, { clock, router, readLandingJob: reader }).tickOnce();
  const tickRow = ledgerRows(w)[0].payload.lanes[0];
  assert.equal(tickRow.reason, 'unverified_ready', 'job_B, not job_A, is the job the record names');
  assert.equal(tickRow.needs_em, true);
});

test('a job named ONLY in `waiting_on` is re-derived from the record, not from collectLaneJobs', async () => {
  // `collectLaneJobs` reads `report.landingJobId` alone, so a job named only in `waiting_on` is invisible
  // to it — the flag would stand for good. The record's own id rule (landingJobIdOf) does pick it up.
  const pureLane = { ticketId: 't1', slug: 'lane-one', waitingOn: { kind: 'landing_job', id: 'job_1' } };
  const pureReports = [{ state: 'ready', landingJobId: null, waitingOn: null, at: new Date(T0 - 5 * MIN).toISOString() }];
  assert.equal(unverifiedReadyNow(true, pureLane, pureReports, () => ({ id: 'job_1', state: 'queued' })), true,
    'the waiting_on job has not landed, so the flag stands');
  assert.equal(unverifiedReadyNow(true, pureLane, pureReports, () => ({ id: 'job_1', state: 'landed' })), false,
    'once the waiting_on job lands the record vouches for the hand-in');

  // Tick level, the same shape through the real store: the report names no job, the LANE row carries the
  // wait, and the reader settles it. `wait_resolved` cannot compete (the fixture job carries no settled
  // `timestamps`), so once the job lands the reason is the ordinary `ready_open`.
  const w = world({ laneCount: 1 });
  const lane = w.tickets[0];
  await report(w, lane, { at: T0 - 5 * MIN, state: 'ready', summary: 'handed in' });
  w.mutate('programLaneUpdate', {
    ticketId: lane.ticketId, waitingOnJson: JSON.stringify({ kind: 'landing_job', id: 'job_1' }), updatedAt: iso(T0 - 5 * MIN),
  });
  const landed = (id) => ({ id, state: 'landed', branch: 'main' });
  const { router, clock } = makeRouter(w);
  await tickFor(w, { clock, router, readLandingJob: landed }).tickOnce();
  const tickRow = ledgerRows(w)[0].payload.lanes[0];
  assert.equal(tickRow.reason, 'ready_open', 'the waiting_on job landed, so nothing is unverified');
  assert.notEqual(tickRow.reason, 'unverified_ready');
});
