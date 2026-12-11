'use strict';

// @test-inputs: ../lib/program/lane-message-kind.js ../lib/program/program-ops.js ../lib/program/report.js ../lib/program/progress-ledger.js ../lib/program/watchdog-wiring.js ../lib/program/events.js ../lib/program/delivery-class.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/program/events/

// CORRECTIONS THAT STICK — the typed `lane.message`, the ack, and the fact the
// Ledger reports.
//
//   `kind` defaults to `info`; an unknown value is refused `invalid_request` field `kind`;
//   A report carrying `ack:['ev_1']` marks that correction acked, and a report that instead
//          triggers the existing reply/* derivation for the same message marks it acked too;
//   A correction unacked for > 30 min appears in the next tick as needs_em:true,
//          reason:'unacked_correction' — and NO `watchdog.alert:unacted_lane_message` row is written;
//   An `info` message never becomes needs_em (asserted over a 24 h fixture);
//   Flag off ⇒ the enqueued payload is byte-identical to today's {text, from?, from_title?,
//          from_line?}, and no correction fact exists at all.
//
// Tier: unit. Real in-memory program store, the real lane-message door, the real report door, the real
// event router and the real ledger tick — fakes only for the clock and the env. No port, no process.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter } = require('../lib/program/events');
const { recordReport } = require('../lib/program/report');
const programOps = require('../lib/program/program-ops');
const { createProgressLedgerTick } = require('../lib/program/watchdog-wiring');
const { WATCHDOG, UNACTED_LANE_MESSAGE_MS, UNACTED_LANE_MESSAGE_MAX_AGE_MS } = require('../lib/program/watchdog');
const {
  laneMessageKindEnabled, parseLaneMessageKind, laneMessageKindOf, withLaneMessageKind, reportAckIds,
  unackedCorrections, LANE_MESSAGE_KINDS, DEFAULT_LANE_MESSAGE_KIND, REPORT_ACK_MAX,
  UNACKED_CORRECTION_MS, UNACKED_CORRECTION_MAX_AGE_MS,
} = require('../lib/program/lane-message-kind');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-16T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

const iso = (ms) => new Date(ms).toISOString();

// --- fixtures -------------------------------------------------------------------------------------

function world({ env = {}, createdAt = T0 } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'prog-one', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: iso(createdAt),
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: iso(createdAt) });
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: 'sess-tl-1', createdAt: iso(createdAt),
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: 'sess-tl-1', programId, role: 'tl', ticketId, joinedAt: iso(createdAt) });
  const clock = { t: T0 };
  const router = createEventRouter({
    store: mutate, db, now: () => clock.t, sessionAlive: () => true, isIdle: () => true,
    env, submit: async () => ({ ok: true }),
  });
  return { db, store, mutate, programId, ticketId, sessionId: 'sess-tl-1', clock, router, env };
}

/** The EM's own door, exactly as the route calls it. */
function sendMessage(w, args = {}) {
  return programOps.laneMessage(
    { callerSessionId: EM, ticketId: w.ticketId, text: 'stop using the legacy reader', ...args },
    { db: w.db, mutate: w.mutate, router: w.router, env: w.env },
  );
}

/** The TL's door, exactly as the route calls it. */
function report(w, input = {}) {
  return recordReport(
    { ctmSessionId: w.sessionId, state: 'progress', summary: 'working', waiting_on: null, question: null, ...input },
    { db: w.db, mutate: w.mutate, now: () => new Date(w.clock.t) },
  );
}

/** Deliver one already-enqueued `lane.message` (what the drain does when the PTY write succeeds). */
function deliver(w, eventId, at) {
  w.mutate('programEventSettle', { id: String(eventId), state: 'delivered', deliveredAtMs: at, nowMs: at });
}

function messageRow(w, eventId) {
  return w.db.prepare('SELECT * FROM program_events WHERE id = ?').get(Number(eventId));
}

function laneMessageRows(w) {
  return w.db.prepare("SELECT * FROM program_events WHERE kind = 'lane.message' ORDER BY id ASC").all();
}

function alertRows(w) {
  return w.db.prepare("SELECT * FROM program_events WHERE kind = 'watchdog.alert' ORDER BY id ASC").all();
}

function ledgerTick(w) {
  return createProgressLedgerTick({
    db: () => w.db, router: w.router, now: () => w.clock.t, env: w.env, readLandingJob: null, silenceReaders: null,
  });
}

function ledgerPayloads(w) {
  return w.db.prepare("SELECT payload_json FROM program_events WHERE kind = 'program.ledger' ORDER BY id ASC").all()
    .map((row) => JSON.parse(row.payload_json));
}

/** The lane's row in the newest ledger payload. */
function newestLaneRow(w) {
  const payloads = ledgerPayloads(w);
  return payloads.length ? payloads[payloads.length - 1].lanes.find((row) => row.ticket_id === w.ticketId) : null;
}

// --- The closed set, the default and the refusal ----------------------------------------------

test('the kind set, its default and its refusals (the pure parser)', () => {
  assert.deepEqual([...LANE_MESSAGE_KINDS], ['correction', 'question', 'decision', 'info']);
  assert.equal(DEFAULT_LANE_MESSAGE_KIND, 'info');
  for (const kind of LANE_MESSAGE_KINDS) {
    assert.deepEqual(parseLaneMessageKind(kind), { ok: true, kind });
    assert.equal(laneMessageKindOf({ kind }), kind);
  }
  // Absent / empty ⇒ the default; anything else is refused (a typo must not silently become `info`).
  assert.deepEqual(parseLaneMessageKind(undefined), { ok: true, kind: 'info' });
  assert.deepEqual(parseLaneMessageKind(null), { ok: true, kind: 'info' });
  assert.deepEqual(parseLaneMessageKind(''), { ok: true, kind: 'info' });
  assert.deepEqual(parseLaneMessageKind('  '), { ok: true, kind: 'info' });
  for (const bad of ['corection', 'Correction', 'fyi', 7, {}, []]) {
    assert.equal(parseLaneMessageKind(bad).ok, false, `${JSON.stringify(bad)} is refused`);
  }
  // PURE: "type only correction and default the rest to info" — the field is written exactly
  // when the caller typed one, and every reader defaults an absent kind to `info`; with the switch OFF
  // nothing is added at all, whatever the caller sent.
  assert.deepEqual(withLaneMessageKind({ text: 'x', from: EM }, true, 'correction'), { text: 'x', from: EM, kind: 'correction' });
  assert.deepEqual(withLaneMessageKind({ text: 'x', from: EM }, true), { text: 'x', from: EM });
  assert.equal(laneMessageKindOf({ text: 'x', from: EM }), 'info', 'an untyped message READS as info');
  assert.deepEqual(withLaneMessageKind({ text: 'x', from: EM }, false, 'correction'), { text: 'x', from: EM });
});

test('the door stores the kind, defaults it to info, and refuses an unknown one with field kind', async () => {
  const w = world();
  const sent = await sendMessage(w, { kind: 'correction' });
  assert.equal(typeof sent.event_id, 'number');
  assert.deepEqual(JSON.parse(messageRow(w, sent.event_id).payload_json).kind, 'correction', 'the kind is on the payload');

  // The default: an untyped message stores no `kind` at all, and every reader answers `info` for it.
  const plain = await sendMessage(w, {});
  const plainPayload = JSON.parse(messageRow(w, plain.event_id).payload_json);
  assert.equal(Object.prototype.hasOwnProperty.call(plainPayload, 'kind'), false);
  assert.equal(laneMessageKindOf(plainPayload), 'info');

  await assert.rejects(
    () => sendMessage(w, { kind: 'corection' }),
    (error) => {
      assert.equal(error.code, 'invalid_request');
      assert.equal(error.field, 'kind', 'the refusal names the field, so a typo is one edit away');
      assert.deepEqual(error.accepted, [...LANE_MESSAGE_KINDS]);
      return true;
    },
  );
  assert.equal(laneMessageRows(w).length, 2, 'a refused message writes nothing');
});

// --- The flag ----------------------------------------------------------------------------------

test('with the flag off the payload is exactly today\'s, and nothing else changes', async () => {
  const w = world({ env: { CTM_PROGRAM_LANE_MESSAGE_KIND: '0' } });
  const sent = await sendMessage(w, { kind: 'correction' });
  const payload = JSON.parse(messageRow(w, sent.event_id).payload_json);
  assert.deepEqual(payload, { text: 'stop using the legacy reader', from: EM },
    'the earlier payload, byte for byte: no `kind`, whatever the caller sent');
  assert.equal(laneMessageKindEnabled({ CTM_PROGRAM_LANE_MESSAGE_KIND: '0' }), false);
  assert.equal(laneMessageKindEnabled({}), true, 'unset is ON (the source default)');
  assert.equal(laneMessageKindEnabled({ CTM_PROGRAM_LANE_MESSAGE_KIND: 'off' }), false);
  // The report's `ack` is not read either: a malformed value is accepted exactly as it was before this
  // change. (The report door has no injected env — lib/program/report.js reads the switch itself — so this
  // one assertion pins the process env around the call and restores it, the pattern tests/program-end
  // .test.js uses for CTM_PROGRAM_LANE_END_GATE.)
  const saved = process.env.CTM_PROGRAM_LANE_MESSAGE_KIND;
  process.env.CTM_PROGRAM_LANE_MESSAGE_KIND = '0';
  try {
    const written = await report(w, { ack: 'not-an-array' });
    assert.equal(typeof written.report_id, 'number', 'flag off: `ack` is not validated at all');
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_LANE_MESSAGE_KIND;
    else process.env.CTM_PROGRAM_LANE_MESSAGE_KIND = saved;
  }
  // ...and with the flag ON, the same value IS refused (the read is at CALL time, never memoized).
  await assert.rejects(() => report(w, { ack: 'not-an-array' }), (error) => error.field === 'ack');
  // ...and no correction fact exists, because no payload carries a kind.
  assert.deepEqual(unackedCorrections({
    db: w.db,
    lane: { programId: w.programId, ctmSessionId: w.sessionId, ticketId: w.ticketId, slug: 'lane-one' },
    reports: [],
    nowMs: T0 + HOUR,
  }), []);
});

// --- the report's ack (first half) --------------------------------------------------------------

test('`ack` is bounded at 20 non-empty ids, refused invalid_request field ack otherwise', async () => {
  assert.deepEqual(reportAckIds(undefined), [], 'most reports acknowledge nothing — never a refusal');
  assert.deepEqual(reportAckIds(['ev_1', ' ev_2 ']), ['ev_1', 'ev_2'], 'ids are trimmed, order preserved');
  assert.equal(REPORT_ACK_MAX, 20);
  for (const bad of ['ev_1', 7, {}, [''], ['ev_1', 5], Array.from({ length: 21 }, (_, i) => `ev_${i}`)]) {
    assert.throws(() => reportAckIds(bad), (error) => error.code === 'invalid_request' && error.field === 'ack',
      `${JSON.stringify(bad)} is refused`);
  }
  const w = world();
  const ok = await report(w, { ack: ['ev_1'] });
  assert.equal(typeof ok.report_id, 'number', 'a well-formed ack is recorded, never refused');
  await assert.rejects(() => report(w, { ack: 'ev_1' }), (error) => error.field === 'ack');
});

// --- The unacked fact, in the ledger, and no alert --------------------------------------------

test('a correction unacked for > 30 min is needs_em/unacked_correction — and writes no alert', async () => {
  const w = world();
  // One correction, delivered 40 minutes ago; one info message beside it, delivered the same moment.
  const correction = await sendMessage(w, { kind: 'correction', text: 'use store-read, not the legacy reader' });
  const info = await sendMessage(w, { kind: 'info', text: 'fyi, the board moved' });
  deliver(w, correction.event_id, T0 - 40 * MIN);
  deliver(w, info.event_id, T0 - 40 * MIN);

  await ledgerTick(w).tickOnce();
  const row = newestLaneRow(w);
  assert.equal(row.needs_em, true);
  assert.equal(row.reason, 'unacked_correction', 'the EM\'s own instruction, unanswered, is the first fact');
  assert.equal(row.since, iso(T0 - 40 * MIN));
  const payloads = ledgerPayloads(w);
  assert.equal(payloads[0].reason, 'needs_em');
  assert.equal(payloads[0].needs_em_count, 1);
  // The fact rides the LEDGER now — the retirement-era alert row is not written.
  assert.equal(alertRows(w).length, 0, 'no watchdog.alert:unacted_lane_message row is written');

  // The lane reports (its next report IS the acknowledgement) — the fact is gone on the next tick.
  await report(w, { summary: 'switched to store-read' });
  w.clock.t += 15 * MIN;
  await ledgerTick(w).tickOnce();
  assert.equal(newestLaneRow(w).reason, null, 'a report after delivery is the ack both paths produce');
  assert.equal(newestLaneRow(w).needs_em, false);
});

test('the reply/* derivation path acks the same correction (the report answers the message)', async () => {
  // The lane was created BEFORE the correction was delivered, so the message falls inside the reply
  // edge's own window — (the lane's createdAt, this report's `at`] on its FIRST report
  // (lib/program/lane-wake.js#isReplyReport).
  const w = world({ createdAt: T0 - 2 * HOUR });
  const correction = await sendMessage(w, { kind: 'correction' });
  deliver(w, correction.event_id, T0 - 40 * MIN);
  // The report is written and THEN routed, exactly as the report door does it: the reply edge is the
  // delivered lane.message inside (previous report, this report] — lib/program/events.js#onReport.
  await report(w, { summary: 'done as you asked' });
  const ids = await w.router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'working' }, after: { stage: 'working', action: null },
    report: { state: 'progress', summary: 'done as you asked' },
  });
  assert.ok(ids.length >= 1, 'the reply derivation fires for a message delivered inside the report window');
  const reply = w.db.prepare("SELECT * FROM program_events WHERE kind = 'lane.stage' ORDER BY id DESC LIMIT 1").get();
  assert.equal(JSON.parse(reply.payload_json).reason, 'reply/progress', 'reason reply/<state>, the rule\'s own derivation');
  await ledgerTick(w).tickOnce();
  assert.equal(newestLaneRow(w).reason, null, 'the inferred ack marks the correction acked too');
});

test('the window is the existing one — younger than 30 min is not yet a fact, older than 24 h is noise', async () => {
  const w = world();
  const lane = { programId: w.programId, ctmSessionId: w.sessionId, ticketId: w.ticketId, slug: 'lane-one' };
  const fresh = await sendMessage(w, { kind: 'correction' });
  const stale = await sendMessage(w, { kind: 'correction' });
  deliver(w, fresh.event_id, T0 - 5 * MIN);
  deliver(w, stale.event_id, T0 - 25 * HOUR);
  const facts = unackedCorrections({ db: w.db, lane, reports: [], nowMs: T0 });
  assert.deepEqual(facts, [], 'inside the window the lane may still be working; past the max age it is noise');
  const pending = await sendMessage(w, { kind: 'correction' });
  deliver(w, pending.event_id, T0 - 31 * MIN);
  assert.deepEqual(unackedCorrections({ db: w.db, lane, reports: [], nowMs: T0 }).map((fact) => fact.id),
    [Number(pending.event_id)]);
  // The numbers are pinned against their owner (lib/program/watchdog.js) — never a second copy.
  assert.equal(UNACKED_CORRECTION_MS, UNACTED_LANE_MESSAGE_MS);
  assert.equal(UNACKED_CORRECTION_MAX_AGE_MS, UNACTED_LANE_MESSAGE_MAX_AGE_MS);
  assert.equal(UNACKED_CORRECTION_MS, 30 * MIN);
  assert.equal(WATCHDOG.tickMs, 60_000, 'the ledger is not the watchdog: it reads the same 30 min window, not its beat');
});

// --- Info never escalates ---------------------------------------------------------------------

test('an `info` message never becomes needs_em, over a 24 h fixture', async () => {
  const w = world();
  const info = await sendMessage(w, { kind: 'info', text: 'the board moved' });
  const untyped = await sendMessage(w, {}); // defaults to info
  deliver(w, info.event_id, T0);
  deliver(w, untyped.event_id, T0);
  const tick = ledgerTick(w);
  for (let index = 0; index < 96; index += 1) {
    w.clock.t = T0 + index * 15 * MIN;
    // eslint-disable-next-line no-await-in-loop
    await tick.tickOnce();
    assert.equal(newestLaneRow(w).needs_em, false, `tick ${index}: info never needs the EM`);
    assert.equal(newestLaneRow(w).reason, null);
  }
  assert.equal(ledgerPayloads(w).length, 96, 'one row per tick, quiet every time');
  assert.equal(ledgerPayloads(w).every((payload) => payload.reason === 'quiet'), true);
  assert.equal(alertRows(w).length, 0, 'and no alert of any kind');
});

// --- the fact's other shapes --------------------------------------------------------------------------

test('the ack is the row-level rule: the lane\'s NEXT report acks every correction delivered at or before it', async () => {
  const w = world();
  const factsNow = (nowMs) => unackedCorrections({
    db: w.db,
    lane: { programId: w.programId, ctmSessionId: w.sessionId, ticketId: w.ticketId, slug: 'lane-one' },
    reports: w.db.prepare('SELECT * FROM program_reports WHERE ticket_id = ? ORDER BY id DESC').all(w.ticketId)
      .map((row) => ({ at: row.at, state: row.state })),
    nowMs,
  });
  const first = await sendMessage(w, { kind: 'correction' });
  deliver(w, first.event_id, T0 - 60 * MIN);
  assert.deepEqual(factsNow(T0).map((fact) => fact.id), [Number(first.event_id)],
    'no report since delivery: the correction is unacked');
  await report(w, { summary: 'acted on it' }); // the lane\'s NEXT report — the acknowledgement
  assert.deepEqual(factsNow(T0).map((fact) => fact.id), [], 'the report at/after delivery is the ack');
  // A correction delivered AFTER that report is open again: the rule is per delivery, not per lane.
  const later = await sendMessage(w, { kind: 'correction' });
  deliver(w, later.event_id, T0 + 60 * MIN);
  assert.deepEqual(factsNow(T0 + 2 * HOUR).map((fact) => fact.id), [Number(later.event_id)]);
  // Another session's correction is not this lane's fact.
  const other = unackedCorrections({
    db: w.db,
    lane: { programId: w.programId, ctmSessionId: 'sess-tl-9', ticketId: w.ticketId, slug: 'lane-one' },
    reports: [],
    nowMs: T0 + 2 * HOUR,
  });
  assert.deepEqual(other, [], 'the read is scoped to the lane\'s own session');
});
