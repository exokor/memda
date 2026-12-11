'use strict';

// @test-inputs: ../lib/program/watchdog.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/program/report.js

// A `lane.message` nobody acted on gets exactly ONE EM `watchdog.alert`, never a re-send.
//
// The rule, verbatim: "the TL's next memda_program_report after delivery for lane.message" is the
// acknowledgement; "If it is not acknowledged within the kind's window, there is exactly ONE
// escalation … lane.message: one watchdog.alert to the EM after 30 min, 'lane X has not acted on your
// message M'." The message is never re-sent, and approvals/questions/asks already have their own
// one-escalation outcomes so they are out of scope here.
//
// Tier: unit. The watchdog is driven through its real entry point (createWatchdog) over an in-memory
// SQLite handle with the real program store, and the platform facts (the clock, per-session activity)
// are fakes — so this file never opens a port, never spawns a process and never reads the wall clock
// for a decision. The alert SINK is durable (it writes the `watchdog.alert` row exactly as
// lib/program/events.js#onWatchdogAlert does), because the de-dup is the receipt ROW itself: that
// is what makes "a fresh watchdog instance produces none" assertable. Thresholds are asserted against
// the shipped constant, never a hard-coded 30.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { recordReport } = require('../lib/program/report');
const {
  createWatchdog, WATCHDOG, UNACTED_LANE_MESSAGE_MS, unactedMessageAlertEnabled, isEmInstruction, hhmmUtc,
} = require('../lib/program/watchdog');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-15T12:00:00.000Z');
const MIN = 60_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

// --- fixtures -------------------------------------------------------------------------------------

/** A program with one live lane and its EM. Every row is written with the real store, so the
 *  watchdog reads exactly what production writes. */
function world({ laneSessionId = 'sess-tl-1', emSessionId = EM } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'prog-one', emCtmSessionId: emSessionId, charterJson: '{"goal_md":"go"}',
    createdAt: iso(T0),
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'prog-one-lane', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: laneSessionId, createdAt: iso(T0),
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: laneSessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0),
  });
  return { db, store, mutate, programId, ticketId, laneSessionId, emSessionId };
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => new Date(clock.t);
  clock.set = (ms) => { clock.t = ms; return clock.t; };
  return clock;
}

/**
 * The alert sink, wired the way lib/program/events.js#onWatchdogAlert wires it: every alert is
 * recorded AND written as a real `watchdog.alert` program_event, because that row IS the de-dup
 * receipt (see escalatedMessageEventIds in lib/program/watchdog.js).
 */
function makeDurableRouter(w) {
  const alerts = [];
  return {
    alerts,
    onWatchdogAlert: async ({ programId, alert }) => {
      alerts.push({ programId, alert });
      const result = await w.mutate('programEventEnqueue', {
        programId,
        targetCtmSessionId: w.emSessionId,
        kind: 'watchdog.alert',
        payloadJson: JSON.stringify(alert || {}),
        nextRetryAtMs: 0,
        createdAtMs: 0,
      });
      return [result.id];
    },
  };
}

function makeWatchdog(w, clock, extra = {}) {
  const router = extra.router || makeDurableRouter(w);
  const watchdog = createWatchdog({
    db: w.db,
    store: w.store,
    router,
    now: clock.now,
    // The lane looks platform-active every tick, so the stall counter never reaches its alert
    // threshold and the ONLY alerts in play are these — the fact under test.
    lastActivityAt: () => clock.t,
    readLandingJob: null,
    mainDivergence: null,
    hostLoad: null,
    env: extra.env,
    unactedWindowMs: extra.unactedWindowMs,
  });
  return { watchdog, alerts: router.alerts };
}

/** Deliver one `lane.message` to the lane, at `at`. `payload` defaults to an EM instruction. */
function deliverLaneMessage(w, { at, text = 'do the thing', payload }) {
  const body = payload === undefined ? { text, from: EM } : payload;
  const { id } = w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify(body), nextRetryAtMs: at, createdAtMs: at,
  });
  w.mutate('programEventSettle', { id: String(id), state: 'delivered', deliveredAtMs: at, nowMs: at });
  return Number(id);
}

function unactedAlerts(alerts) {
  return alerts.filter((entry) => entry.alert && entry.alert.type === 'unacted_lane_message');
}

function laneMessageRows(w, kind = 'lane.message') {
  return w.db.prepare('SELECT * FROM program_events WHERE program_id = ? AND kind = ? ORDER BY id')
    .all(w.programId, kind);
}

function report(w, { at, state = 'progress', summary = 'working' }) {
  return recordReport(
    { ctmSessionId: w.laneSessionId, state, summary, waiting_on: null, question: null },
    { db: w.db, mutate: w.mutate, now: () => new Date(at) },
  );
}

// --- the constant and the switch ------------------------------------------------------------------

test('the window is 30 min in the shipped constant, and the switch is ON unless exactly \'0\'', () => {
  assert.equal(UNACTED_LANE_MESSAGE_MS, 30 * 60_000);
  assert.equal(unactedMessageAlertEnabled({}), true, 'unset is ON');
  assert.equal(unactedMessageAlertEnabled({ CTM_PROGRAM_UNACTED_MESSAGE_ALERT: '1' }), true);
  // The read is `!== '0'`, so every value but the literal '0' leaves the step on.
  assert.equal(unactedMessageAlertEnabled({ CTM_PROGRAM_UNACTED_MESSAGE_ALERT: 'false' }), true, 'only \'0\' is off');
  assert.equal(unactedMessageAlertEnabled({ CTM_PROGRAM_UNACTED_MESSAGE_ALERT: '0' }), false);
});

test('the instruction discriminator is payload.from === the EM session, and the hour is UTC', () => {
  const program = { emCtmSessionId: EM };
  assert.equal(isEmInstruction({ text: 'go', from: EM }, program), true, 'an EM instruction counts');
  assert.equal(isEmInstruction({ text: 'fyi' }, program), false, 'the info-line shape ({text}) is not an instruction');
  assert.equal(isEmInstruction({ text: 'x', from: 'sess-peer' }, program), false, 'a non-EM sender is not the EM');
  assert.equal(isEmInstruction({ text: 'x', from: EM }, { emCtmSessionId: '' }), false, 'a program with no EM has none');
  assert.equal(isEmInstruction(null, program), false, 'no payload is not an instruction');
  assert.equal(hhmmUtc(Date.parse('2026-11-15T09:05:00.000Z')), '09:05 UTC');
});

// --- exactly one alert, 30 min after delivery, never on a second tick ---------------------

test('a delivered lane.message with no later report alerts the EM ONCE at 30 min — and never again', async () => {
  const w = world();
  const clock = fakeClock();
  const eventId = deliverLaneMessage(w, { at: T0 });

  // Inside the window: nothing yet.
  clock.set(T0 + 29 * MIN);
  const first = makeWatchdog(w, clock);
  assert.deepEqual(await first.watchdog.tickOnce(), { programs: 1, lanes: 1, alerts: 0, batches: 0 });
  assert.equal(unactedAlerts(first.alerts).length, 0, 'nothing inside the 30 min window');

  // At the window: exactly one alert, naming the message.
  clock.set(T0 + 30 * MIN);
  await first.watchdog.tickOnce();
  const sent = unactedAlerts(first.alerts);
  assert.equal(sent.length, 1, 'exactly one EM alert at the window');
  assert.equal(sent[0].programId, w.programId);
  assert.equal(sent[0].alert.unacted_event_id, eventId, 'the alert names the message it is about');
  assert.match(
    sent[0].alert.alert || '',
    new RegExp(`^lane prog-one-lane has not acted on your message from 12:00 UTC \\(event ${eventId}\\) — check it, or close the lane$`),
    'the sentence, verbatim',
  );
  assert.equal(sent[0].alert.lane, 'prog-one-lane');
  assert.equal(sent[0].alert.delivered_at, iso(T0));

  // A second tick of the SAME instance: no repeat.
  clock.set(T0 + 31 * MIN);
  await first.watchdog.tickOnce();
  assert.equal(unactedAlerts(first.alerts).length, 1, 'one alert per event id, ever');

  // A FRESH watchdog instance over the same store: still no repeat (the de-dup is the durable row).
  clock.set(T0 + 32 * MIN);
  const fresh = makeWatchdog(w, clock);
  await fresh.watchdog.tickOnce();
  assert.equal(unactedAlerts(fresh.alerts).length, 0, 'a restart does not re-alert');
});

test('the alert is never a re-send — the lane sees no second lane.message', async () => {
  const w = world();
  const clock = fakeClock();
  deliverLaneMessage(w, { at: T0 });
  clock.set(T0 + 45 * MIN);
  const { watchdog, alerts } = makeWatchdog(w, clock);
  await watchdog.tickOnce();
  await watchdog.tickOnce();
  assert.equal(unactedAlerts(alerts).length, 1, 'one alert');
  assert.equal(laneMessageRows(w).length, 1, 'the message is never re-sent');
});

// --- a report, an ended lane, or a changed holder means no alert --------------------------

test('a report after the message is the acknowledgement — no alert', async () => {
  const w = world();
  const clock = fakeClock();
  deliverLaneMessage(w, { at: T0 });
  await report(w, { at: T0 + 5 * MIN });
  clock.set(T0 + 40 * MIN);
  const { watchdog, alerts } = makeWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(unactedAlerts(alerts).length, 0, 'the lane acted on it');
});

test('a report BEFORE the message does not count as acting on it', async () => {
  const w = world();
  const clock = fakeClock();
  await report(w, { at: T0 - 5 * MIN });
  deliverLaneMessage(w, { at: T0 });
  clock.set(T0 + 31 * MIN);
  const { watchdog, alerts } = makeWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(unactedAlerts(alerts).length, 1, 'the report predates the message');
});

test('an ENDED lane never alerts', async () => {
  const w = world();
  const clock = fakeClock();
  deliverLaneMessage(w, { at: T0 });
  w.mutate('programLaneUpdate', {
    ticketId: w.ticketId, updatedAt: iso(T0 + MIN),
    endedJson: JSON.stringify({ at: iso(T0 + MIN), by: 'em', outcome: 'dropped', reason: 'done' }),
  });
  clock.set(T0 + 40 * MIN);
  const { watchdog, alerts } = makeWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(unactedAlerts(alerts).length, 0, 'an ended lane has nobody to chase');
});

test('a rebound lane whose holder changed never alerts the old message', async () => {
  const w = world();
  const clock = fakeClock();
  deliverLaneMessage(w, { at: T0 });
  // The lane is handed to a different session — the "same holder" rule no longer holds.
  w.mutate('programLaneRebind', {
    ticketId: w.ticketId, expectedCtmSessionId: w.laneSessionId, ctmSessionId: 'sess-tl-2', updatedAt: iso(T0 + MIN),
  });
  clock.set(T0 + 40 * MIN);
  const { watchdog, alerts } = makeWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(unactedAlerts(alerts).length, 0, 'the message was addressed to the previous holder');
});

// --- FYI lines never alert, and '0' disables the step -------------------------------------

test('an FYI/info lane.message (no payload.from) never alerts', async () => {
  const w = world();
  const clock = fakeClock();
  // The lane-approvals info-line shape: payload { text } with no sender at all.
  deliverLaneMessage(w, { at: T0, payload: { text: 'approval abc needs the owner; it was not sent to you.' } });
  clock.set(T0 + 40 * MIN);
  const { watchdog, alerts } = makeWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(unactedAlerts(alerts).length, 0, 'an FYI line is not an instruction');
});

test('CTM_PROGRAM_UNACTED_MESSAGE_ALERT=0 disables the step', async () => {
  const w = world();
  const clock = fakeClock();
  deliverLaneMessage(w, { at: T0 });
  clock.set(T0 + 40 * MIN);
  const { watchdog, alerts } = makeWatchdog(w, clock, { env: { CTM_PROGRAM_UNACTED_MESSAGE_ALERT: '0' } });
  await watchdog.tickOnce();
  assert.equal(unactedAlerts(alerts).length, 0, 'the switch is off');
});

// --- the window's two edges and its override ------------------------------------------------------

test('a message older than 24 h is outside the step\'s window', async () => {
  const w = world();
  const clock = fakeClock();
  deliverLaneMessage(w, { at: T0 });
  clock.set(T0 + 25 * 3600_000);
  const { watchdog, alerts } = makeWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(unactedAlerts(alerts).length, 0, 'too old to chase');
});

test('deps.unactedWindowMs overrides the 30-minute window', async () => {
  const w = world();
  const clock = fakeClock();
  deliverLaneMessage(w, { at: T0 });
  clock.set(T0 + 6 * MIN);
  const { watchdog, alerts } = makeWatchdog(w, clock, { unactedWindowMs: 5 * MIN });
  await watchdog.tickOnce();
  assert.equal(unactedAlerts(alerts).length, 1, 'the override is honoured');
  assert.equal(WATCHDOG.tickMs, 60_000, 'the other constants are untouched');
});
