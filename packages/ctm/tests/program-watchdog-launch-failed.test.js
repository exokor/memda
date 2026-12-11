'use strict';

// @test-inputs: ../lib/program/watchdog-wiring-deps.js ../lib/program/lane-launch-failure.js
//   ../lib/program/board.js ../lib/program/store-read.js ../lib/storage/program-store.js
//   ../lib/migrations/v64-program-store.js ../lib/migrations/v73-program-lane-brief.js
//   ../lib/program/watchdog.js ../lib/program/watchdog-lane-steps.js ../lib/program/watchdog-wiring.js
//   ../lib/program/lane-silence.js ../lib/program/events.js ../lib/program/events-render.js
//   ../lib/program/progress-ledger.js ../lib/program/report.js ../lib/program/stage.js

// The LAUNCH-FAILURE PASS the lane watchdog tick runs: ONE `lane.stage {reason:'launch_failed'}` event
// per (ticket, launch) to the program's EM, deduped by the event row the first push wrote, so a restart
// (or a second tick) never re-sends it and a later launch always earns its own.
//
// The second half is the SILENCE step's launch-time annotation, moved here from
// tests/program-watchdog-silence.test.js (that file reached its line cap): whether a lane-silence nudge
// was ever handed to the lane, and what the EM's line says about it.
//
// Tier: unit. In-memory handle, recorded router, injected status reader — no port, no child process, no
// process.env write.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { buildBoard } = require('../lib/program/board');
const { createLaunchFailureStep } = require('../lib/program/watchdog-wiring-deps');
const { recordReport } = require('../lib/program/report');
const { createWatchdog } = require('../lib/program/watchdog');
const { createEventRouter } = require('../lib/program/events');
const { eventLine } = require('../lib/program/events-render');
const { LANE_SILENT_NUDGE_MS, LANE_SILENT_ESCALATE_MS } = require('../lib/program/lane-silence');
const { ledgerRowFor } = require('../lib/program/progress-ledger');
const {
  createAgentActivityMsFor, createLiveWorkerIdsFor, lastLaneSilenceAtMs, laneSilenceNudgeDelivery,
} = require('../lib/program/watchdog-wiring');

const EM = 'sess-em-0001';
const LANE_SESSION = 'sess-lane-0001';
const TICKET = 'lane_test0001';
const LAUNCH_AT = '2026-01-01T16:50:00.000Z';
const T0 = Date.parse(LAUNCH_AT);
const EARLIER_REPORT_AT = '2026-01-01T01:47:00.000Z';
const MIN = 60_000;
const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

/** An ISO stamp for a millisecond value (the silence fixtures below are all relative to `T0`). */
function iso(ms) {
  return new Date(ms).toISOString();
}

/**
 * One program, one open lane and its reports, over the real program store.
 * @param {{launchedAt?:string|null, briefState?:string, briefAt?:string|null, reportAts?:string[],
 *   emCtmSessionId?:string|null, ended?:boolean}} opts
 */
function world({ launchedAt = LAUNCH_AT, briefState = 'delivered', briefAt = EARLIER_REPORT_AT, reportAts = [EARLIER_REPORT_AT], emCtmSessionId = EM, ended = false } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = `prg_${Math.random().toString(36).slice(2, 8)}`;
  store.mutate('programCreate', { id: programId, slug: 'prog-launch', title: 'prog-launch', emCtmSessionId, charter: {}, createdAt: LAUNCH_AT });
  store.mutate('programLaneCreate', {
    programId, ticketId: TICKET, slug: 'lane-launch', title: 'prog-launch/lane-launch', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: LANE_SESSION, createdAt: LAUNCH_AT,
  });
  store.mutate('programLaneUpdate', {
    ticketId: TICKET,
    briefJson: JSON.stringify({
      state: briefState,
      at: briefAt,
      ...(launchedAt === null ? {} : { launched_at: launchedAt }),
      epoch: 'resume',
      session_id: LANE_SESSION,
    }),
    ...(ended ? { endedJson: JSON.stringify({ at: LAUNCH_AT, by: 'ctm', outcome: 'completed', reason: 'done' }) } : {}),
  });
  for (const at of reportAts) {
    store.mutate('programReportAppend', { ticketId: TICKET, ctmSessionId: LANE_SESSION, state: 'progress', summary: 'working', at });
  }
  return { db, store, programId };
}

/** A router that writes the row exactly as the production one does, recording every enqueue. */
function router(store, enqueued) {
  return {
    enqueue: async ({ programId, target, kind, payload }) => {
      enqueued.push({ programId, target, kind, payload });
      store.mutate('programEventEnqueue', {
        programId, targetCtmSessionId: target, kind, payloadJson: JSON.stringify(payload),
        nextRetryAtMs: T0, createdAtMs: T0,
      });
      return enqueued.length;
    },
  };
}

function eventsOf(db) {
  return db.prepare("SELECT kind, target_ctm_session_id, payload_json FROM program_events ORDER BY id").all()
    .map((row) => ({ kind: row.kind, target: row.target_ctm_session_id, payload: JSON.parse(row.payload_json) }));
}

test('a relaunched lane whose only report predates the launch pushes ONE lane.stage to the EM', async () => {
  const w = world();
  const enqueued = [];
  const step = createLaunchFailureStep({ db: () => w.db, store: w.store.mutate, router: router(w.store, enqueued), sessionStatusFor: () => 'idle' });

  const result = await step.run(T0 + 21 * 60_000);

  assert.deepEqual(result, { pushed: 1, pushed_tickets: [TICKET] });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].target, EM, 'the event goes to the program EM');
  assert.equal(enqueued[0].kind, 'lane.stage');
  assert.deepEqual(enqueued[0].payload, {
    ticket_id: TICKET,
    slug: 'lane-launch',
    stage: 'blocked',
    reason: 'launch_failed',
    block_code: 'no_first_report',
    detail: 'No report 20 min after the brief was delivered.',
    launched_at: LAUNCH_AT,
  });
  assert.deepEqual(eventsOf(w.db).map((row) => row.payload.reason), ['launch_failed']);
});

test('the next tick pushes nothing: the event row IS the receipt', async () => {
  const w = world();
  const enqueued = [];
  const step = createLaunchFailureStep({ db: () => w.db, store: w.store.mutate, router: router(w.store, enqueued), sessionStatusFor: () => 'idle' });

  assert.equal((await step.run(T0 + 21 * 60_000)).pushed, 1);
  assert.deepEqual(await step.run(T0 + 22 * 60_000), { pushed: 0, pushed_tickets: [] });
  assert.deepEqual(await step.run(T0 + 40 * 60_000), { pushed: 0, pushed_tickets: [] });
  assert.equal(eventsOf(w.db).length, 1, 'exactly one row across ticks');
});

test('a report filed after the launch clears it, and the row already written is not withdrawn', async () => {
  const w = world({ reportAts: [EARLIER_REPORT_AT, new Date(T0 + 5 * 60_000).toISOString()] });
  const enqueued = [];
  const step = createLaunchFailureStep({ db: () => w.db, store: w.store.mutate, router: router(w.store, enqueued), sessionStatusFor: () => 'idle' });

  assert.deepEqual(await step.run(T0 + 21 * 60_000), { pushed: 0, pushed_tickets: [] });
  assert.deepEqual(eventsOf(w.db), [], 'a lane that spoke after its launch is not a launch failure');
});

test('an exited lead reads lead_exited, and an unconfirmed brief reads brief_unconfirmed', async () => {
  const exited = world({ briefState: 'pending', briefAt: null, reportAts: [] });
  const exitedSeen = [];
  const exitedStep = createLaunchFailureStep({
    db: () => exited.db, store: exited.store.mutate, router: router(exited.store, exitedSeen), sessionStatusFor: () => 'exited',
  });
  assert.equal((await exitedStep.run(T0 + 60_000)).pushed, 1);
  assert.equal(exitedSeen[0].payload.block_code, 'lead_exited');

  const unconfirmed = world({ briefState: 'unconfirmed', briefAt: LAUNCH_AT, reportAts: [] });
  const seen = [];
  const unconfirmedStep = createLaunchFailureStep({
    db: () => unconfirmed.db, store: unconfirmed.store.mutate, router: router(unconfirmed.store, seen), sessionStatusFor: () => 'idle',
  });
  assert.equal((await unconfirmedStep.run(T0 + 60_000)).pushed, 1);
  assert.equal(seen[0].payload.block_code, 'brief_unconfirmed');
});

test('a LATER launch is a new fact: the same lane earns one more event, and only one', async () => {
  const w = world();
  const enqueued = [];
  const step = createLaunchFailureStep({ db: () => w.db, store: w.store.mutate, router: router(w.store, enqueued), sessionStatusFor: () => 'idle' });

  assert.equal((await step.run(T0 + 21 * 60_000)).pushed, 1);

  const second = new Date(T0 + 30 * 60_000).toISOString();
  w.store.mutate('programLaneUpdate', {
    ticketId: TICKET,
    briefJson: JSON.stringify({ state: 'delivered', at: LAUNCH_AT, launched_at: second, epoch: 'resume', session_id: LANE_SESSION }),
  });

  assert.equal((await step.run(Date.parse(second) + 21 * 60_000)).pushed, 1, 'the relaunched lane is alerted for ITS launch');
  assert.deepEqual(eventsOf(w.db).map((row) => row.payload.launched_at), [LAUNCH_AT, second]);
  assert.equal((await step.run(Date.parse(second) + 22 * 60_000)).pushed, 0, 'and never twice for that launch');
});

test('a brief with no launch stamp dedups on the null stamp: at most one alert for that lane', async () => {
  const w = world({ launchedAt: null, briefState: 'delivered', briefAt: EARLIER_REPORT_AT, reportAts: [] });
  const enqueued = [];
  const step = createLaunchFailureStep({ db: () => w.db, store: w.store.mutate, router: router(w.store, enqueued), sessionStatusFor: () => 'idle' });

  assert.equal((await step.run(T0 + 21 * 60_000)).pushed, 1);
  assert.equal(enqueued[0].payload.launched_at, null);
  assert.equal((await step.run(T0 + 24 * 60_000)).pushed, 0);
  assert.equal(eventsOf(w.db).length, 1);
});

test('a lane that reported is never a launch failure, whatever its brief says', async () => {
  const w = world({ reportAts: [EARLIER_REPORT_AT, new Date(T0 + 60_000).toISOString()] });
  const enqueued = [];
  const step = createLaunchFailureStep({ db: () => w.db, store: w.store.mutate, router: router(w.store, enqueued), sessionStatusFor: () => 'exited' });

  assert.deepEqual(await step.run(T0 + 21 * 60_000), { pushed: 0, pushed_tickets: [] });
  assert.deepEqual(eventsOf(w.db), []);
});

test('a program with no EM, and a database with no program tables, are both silent non-errors', async () => {
  const noEm = world({ emCtmSessionId: null });
  const noEmSeen = [];
  const noEmStep = createLaunchFailureStep({ db: () => noEm.db, store: noEm.store.mutate, router: router(noEm.store, noEmSeen), sessionStatusFor: () => 'idle' });
  assert.deepEqual(await noEmStep.run(T0 + 21 * 60_000), { pushed: 0, pushed_tickets: [] }, 'no EM: nothing to wake');
  assert.deepEqual(eventsOf(noEm.db), []);

  const bare = new Database(':memory:');
  OPEN_DBS.push(bare);
  const bareStep = createLaunchFailureStep({ db: () => bare, store: () => {}, router: { enqueue: async () => 1 }, sessionStatusFor: () => 'idle' });
  assert.deepEqual(await bareStep.run(T0 + 21 * 60_000), { pushed: 0, pushed_tickets: [] }, 'no schema: no lane to alert about');
});

test('with no router the event goes through the owner mutation, and an ENDED lane is never alerted', async () => {
  const w = world();
  const writes = [];
  const step = createLaunchFailureStep({
    db: () => w.db,
    store: async (op, args) => { writes.push([op, args]); w.store.mutate(op, args); },
    sessionStatusFor: () => 'idle',
  });

  assert.equal((await step.run(T0 + 21 * 60_000)).pushed, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], 'programEventEnqueue');
  assert.equal(writes[0][1].targetCtmSessionId, EM);
  assert.equal(writes[0][1].kind, 'lane.stage');

  const ended = world({ ended: true });
  const endedSeen = [];
  const endedStep = createLaunchFailureStep({ db: () => ended.db, store: ended.store.mutate, router: router(ended.store, endedSeen), sessionStatusFor: () => 'idle' });
  assert.deepEqual(await endedStep.run(T0 + 21 * 60_000), { pushed: 0, pushed_tickets: [] });
});

// The SAME verdict, off the READER the owner sees: the board's lane row and the tick's push agree,
// because both ask lib/program/lane-launch-failure.js through the same brief reader.
test('the launch failure the tick pushes is the one the board calls blocked/launch_failed', () => {
  // The shape a relaunch writes: the brief is stamped delivered AT the launch instant, and the lane's
  // only report came from the process it replaced.
  const stale = world({ briefAt: LAUNCH_AT });
  const staleRow = buildBoard(stale.db, stale.programId, { sessionStatusFor: () => 'running', now: () => T0 + 21 * 60_000 })
    .lanes.find((lane) => lane.ticket_id === TICKET);
  assert.equal(staleRow.stage.stage, 'blocked');
  assert.equal(staleRow.stage.block_code, 'launch_failed');
  assert.equal(staleRow.launch_failure.reason, 'no_first_report');
  assert.equal(staleRow.launch_failure.at, LAUNCH_AT, 'the failure reads off THIS launch');
  assert.equal(staleRow.brief_state, 'delivered');

  const spoke = world({ reportAts: [EARLIER_REPORT_AT, new Date(T0 + 5 * 60_000).toISOString()] });
  const spokeRow = buildBoard(spoke.db, spoke.programId, { sessionStatusFor: () => 'running', now: () => T0 + 21 * 60_000 })
    .lanes.find((lane) => lane.ticket_id === TICKET);
  assert.deepEqual(spokeRow.stage, { stage: 'working' }, 'a report filed after the launch keeps the lane working');
});

test('a lane with no launch stamp keeps the board behaviour it had before the stamp existed', () => {
  const w = world({ launchedAt: null, briefAt: new Date(T0 - 21 * 60_000).toISOString(), reportAts: [] });
  const row = buildBoard(w.db, w.programId, { sessionStatusFor: () => 'running', now: () => T0 })
    .lanes.find((lane) => lane.ticket_id === TICKET);
  assert.equal(row.stage.stage, 'blocked');
  assert.equal(row.launch_failure.reason, 'no_first_report');
});

test('an event row whose payload is not JSON is not read as "this launch was already pushed"', async () => {
  const w = world();
  const enqueued = [];
  const step = createLaunchFailureStep({ db: () => w.db, store: w.store.mutate, router: router(w.store, enqueued), sessionStatusFor: () => 'idle' });

  // A lane.stage row for THIS ticket whose payload cannot be parsed at all: it names no launch, so it
  // must not stand in for the alert this launch still owes the EM.
  w.store.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: EM, kind: 'lane.stage', payloadJson: '{"ticket_id":"lane_test0001"',
    nextRetryAtMs: T0, createdAtMs: T0,
  });

  assert.equal((await step.run(T0 + 21 * 60_000)).pushed, 1, 'the unreadable row is no receipt');

  // ...and the row this push wrote IS the receipt for the next tick.
  assert.deepEqual(await step.run(T0 + 22 * 60_000), { pushed: 0, pushed_tickets: [] });
  // Raw count: the helper above parses payloads, and one of these two deliberately does not parse.
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n, 2, 'the malformed row, then the alert');
});

// --- the silence step's own delivery annotations -----------------------------------------------------
// A lane-silence nudge or escalation is a LAUNCH-TIME fact about a lane, so its reader and the sentence
// the EM reads live beside the launch-failure pass. Moved here from tests/program-watchdog-silence.test.js
// (that file reached its line cap). Every id, slug and time is invented.

// One temp directory per test FILE for the decision receipts the silence step writes (its production
// default is `<dataDir>/logs/lane-silence`); the path is injected so a test run leaves no droppings there.
const RECEIPT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-watchdog-launch-failed-receipts-'));
test.after(() => { fs.rmSync(RECEIPT_ROOT, { recursive: true, force: true }); });

function receiptPathIn(dir) {
  return (lane) => path.join(dir, `${lane.ticketId}.jsonl`);
}

/** The in-memory handle, the real program store, and the `worker_sessions` table the liveness read uses. */
function silentWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec('CREATE TABLE IF NOT EXISTS worker_sessions ('
    + 'ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, terminal_status TEXT, terminal_at TEXT)');
  const store = createProgramStore({ getCoreDb: () => db });
  return { db, store, mutate: (op, args) => store.mutate(op, args) };
}

function silentProgram(w, slug) {
  return w.mutate('programCreate', {
    slug, title: slug, emCtmSessionId: EM, charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(T0),
  }).id;
}

function silentLane(w, programId, { slug } = {}) {
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: LANE_SESSION, createdAt: iso(T0),
  }).ticket_id;
  w.mutate('programMemberUpsert', { ctmSessionId: LANE_SESSION, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
  return ticketId;
}

function silentReport(w, { at }) {
  return recordReport(
    { ctmSessionId: LANE_SESSION, state: 'progress', summary: 'working' },
    { db: w.db, mutate: w.mutate, now: () => new Date(at) },
  );
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => new Date(clock.t);
  clock.set = (ms) => { clock.t = ms; return clock.t; };
  return clock;
}

function silentRouter(w, clock) {
  return createEventRouter({
    store: w.mutate, db: w.db, now: () => clock.t,
    sessionAlive: () => true, isIdle: () => true, env: {}, submit: async () => ({ ok: true }),
  });
}

/** A watchdog over the PRODUCTION silence readers; only the platform facts are fakes. */
function silentWatchdog(w, clock) {
  const getSession = () => null;
  const watchdog = createWatchdog({
    db: w.db,
    laneSilenceReceiptPath: receiptPathIn(RECEIPT_ROOT),
    store: (op, args) => w.store.mutate(op, args),
    router: silentRouter(w, clock),
    now: clock.now,
    lastActivityAt: () => null,
    readLandingJob: null,
    laneLiveness: () => ({ state: 'live' }),
    sessionStatusFor: () => 'idle',
    agentActivityMsFor: createAgentActivityMsFor({ getSession, statusLedgerVerdict: null }),
    liveWorkerIdsFor: createLiveWorkerIdsFor({ db: () => w.db, getSession }),
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs,
    laneSilenceNudgeDelivery,
  });
  return { watchdog };
}

function nudgeRowsOf(db, ticketId) {
  return db.prepare(`SELECT * FROM program_events WHERE kind = 'lane.message'
    AND json_extract(payload_json, '$.source') = 'lane_silence'
    AND json_extract(payload_json, '$.ticket_id') = ?`).all(String(ticketId));
}

function alertRowsOf(db, ticketId) {
  return db.prepare(`SELECT * FROM program_events WHERE kind = 'watchdog.alert'
    AND json_extract(payload_json, '$.type') = 'lane_silent'
    AND json_extract(payload_json, '$.ticket_id') = ?`).all(String(ticketId));
}

function payloadOfRow(row) {
  return JSON.parse(String(row.payload_json));
}

test('laneSilenceNudgeDelivery reads the NEWEST nudge\'s own delivery state, or null when there is none', () => {
  const w = silentWorld();
  const programId = silentProgram(w, 'prog-delivery');
  const ticketId = silentLane(w, programId, { slug: 'lane-one' });
  const write = (payload, state, lastError, at) => w.db.prepare(
    'INSERT INTO program_events (program_id, target_ctm_session_id, kind, payload_json, state, last_error, next_retry_at_ms, created_at_ms) VALUES (?,?,?,?,?,?,?,?)',
  ).run(programId, LANE_SESSION, 'lane.message', JSON.stringify(payload), state, lastError, at, at);

  assert.equal(laneSilenceNudgeDelivery(w.db, ticketId), null, 'nothing nudged yet');
  // An ordinary lane message is not a nudge row.
  write({ text: 'from your EM' }, 'pending', null, T0 + MIN);
  assert.equal(laneSilenceNudgeDelivery(w.db, ticketId), null);

  write({ source: 'lane_silence', ticket_id: ticketId, reason: 'silent' }, 'pending', 'target_busy', T0 + 2 * MIN);
  assert.equal(laneSilenceNudgeDelivery(w.db, ticketId), 'held:target_busy', 'still on the queue: the queue\'s own reason');
  write({ source: 'lane_silence', ticket_id: ticketId, reason: 'silent' }, 'pending', null, T0 + 3 * MIN);
  assert.equal(laneSilenceNudgeDelivery(w.db, ticketId), 'held:', 'a row with no recorded error still reads "held"');
  write({ source: 'lane_silence', ticket_id: ticketId, reason: 'silent' }, 'delivered', null, T0 + 4 * MIN);
  assert.equal(laneSilenceNudgeDelivery(w.db, ticketId), 'delivered');
  write({ source: 'lane_silence', ticket_id: ticketId, reason: 'silent' }, 'target_gone', 'member_says_gone', T0 + 5 * MIN);
  assert.equal(laneSilenceNudgeDelivery(w.db, ticketId), 'gone', 'the NEWEST row wins');

  // A database with no program tables is "no nudge row", never an error.
  const bare = new Database(':memory:');
  OPEN_DBS.push(bare);
  assert.equal(laneSilenceNudgeDelivery(bare, ticketId), null);
});

test('the escalation carries the nudge\'s DELIVERY state, and a nudge CTM never delivered is not read as a silent lane', async () => {
  const w = silentWorld();
  const programId = silentProgram(w, 'prog-one');
  const ticketId = silentLane(w, programId, { slug: 'lane-one' });
  await silentReport(w, { at: T0 });
  const nudgedAt = T0 + LANE_SILENT_NUDGE_MS;
  const clock = fakeClock(nudgedAt);
  const { watchdog } = silentWatchdog(w, clock);
  await watchdog.tickOnce();
  const [nudge] = nudgeRowsOf(w.db, ticketId);
  assert.equal(nudge.state, 'pending', 'the fixture nudge is still on the queue');

  // The queue has been retrying and failing to reach the lane for the whole grace window.
  w.db.prepare('UPDATE program_events SET last_error = ? WHERE id = ?').run('target_busy', nudge.id);
  clock.set(nudgedAt + LANE_SILENT_ESCALATE_MS);
  await watchdog.tickOnce();
  const [alert] = alertRowsOf(w.db, ticketId);
  assert.equal(payloadOfRow(alert).nudge_delivery, 'held:target_busy', 'the alert names the queue\'s own reason');
  const line = eventLine({ id: alert.id, programId, targetCtmSessionId: EM, kind: 'watchdog.alert', payload: payloadOfRow(alert) });
  assert.match(line, /the nudge was never delivered \(target_busy\)/, `a delivery fault, not a silent lane — got ${JSON.stringify(line)}`);
  assert.equal(line.includes('it did not respond'), false, 'never claims the lane was asked when it was not');
});

test('a nudge the queue DID deliver keeps the "did not respond" reading', async () => {
  const w = silentWorld();
  const programId = silentProgram(w, 'prog-one');
  const ticketId = silentLane(w, programId, { slug: 'lane-one' });
  await silentReport(w, { at: T0 });
  const nudgedAt = T0 + LANE_SILENT_NUDGE_MS;
  const clock = fakeClock(nudgedAt);
  const { watchdog } = silentWatchdog(w, clock);
  await watchdog.tickOnce();
  const [nudge] = nudgeRowsOf(w.db, ticketId);
  w.db.prepare("UPDATE program_events SET state = 'delivered', delivered_at_ms = ? WHERE id = ?").run(nudgedAt + MIN, nudge.id);

  clock.set(nudgedAt + LANE_SILENT_ESCALATE_MS);
  await watchdog.tickOnce();
  const [alert] = alertRowsOf(w.db, ticketId);
  assert.equal(payloadOfRow(alert).nudge_delivery, 'delivered');
  const line = eventLine({ id: alert.id, programId, targetCtmSessionId: EM, kind: 'watchdog.alert', payload: payloadOfRow(alert) });
  assert.match(line, /and it did not respond/);
});

test('a nudge whose target the queue settled `target_gone` says the session is gone', async () => {
  const w = silentWorld();
  const programId = silentProgram(w, 'prog-one');
  const ticketId = silentLane(w, programId, { slug: 'lane-one' });
  await silentReport(w, { at: T0 });
  const nudgedAt = T0 + LANE_SILENT_NUDGE_MS;
  const clock = fakeClock(nudgedAt);
  const { watchdog } = silentWatchdog(w, clock);
  await watchdog.tickOnce();
  const [nudge] = nudgeRowsOf(w.db, ticketId);
  w.db.prepare("UPDATE program_events SET state = 'target_gone', last_error = 'member_says_gone' WHERE id = ?").run(nudge.id);

  clock.set(nudgedAt + LANE_SILENT_ESCALATE_MS);
  await watchdog.tickOnce();
  const [alert] = alertRowsOf(w.db, ticketId);
  assert.equal(payloadOfRow(alert).nudge_delivery, 'gone');
  const line = eventLine({ id: alert.id, programId, targetCtmSessionId: EM, kind: 'watchdog.alert', payload: payloadOfRow(alert) });
  assert.match(line, /the nudge was never delivered \(the lane's session is gone\)/);
});

test('a payload with no delivery evidence keeps the old sentence', () => {
  // Back-compat: an alert row written before the delivery field existed renders exactly as it did.
  const line = eventLine({
    kind: 'watchdog.alert',
    payload: { type: 'lane_silent', lane: 'lane-one', ticket_id: 'tk-legacy', silence_ms: 30 * MIN, nudged_at: iso(T0), reason: 'silent' },
  });
  assert.match(line, /and it did not respond$/);
});

test('a RELAUNCHED lane ages `escalation_due` from its launch, not the replaced process\'s report', () => {
  // Same rule as the silence episode: a relaunch begins a new episode, so the freshness stamp must not
  // reach back past it. Without the launch stamp (`brief_json.launched_at`) the old report wins.
  const relaunchedAt = T0 - 30 * MIN;
  const lane = {
    ticketId: 'tk_relaunch', slug: 'lane-relaunched', stallCount: 0,
    brief: { state: 'delivered', at: iso(relaunchedAt), launched_at: iso(relaunchedAt), epoch: 'resume', session_id: LANE_SESSION },
  };
  const staleReport = [{ at: iso(T0 - 300 * MIN), state: 'progress' }];
  const row = ledgerRowFor(lane, staleReport, { escalation: { reason: 'stalled' } }, T0);
  assert.equal(row.reason, 'escalation_due');
  assert.equal(row.since, iso(relaunchedAt), 'the fact ages from the launch, never from the process it replaced');

  // A lane with no launch stamp keeps the report-stamp reading it always had.
  const unstamped = ledgerRowFor(
    { ticketId: 'tk_plain', slug: 'lane-plain', stallCount: 0 },
    staleReport, { escalation: { reason: 'stalled' } }, T0,
  );
  assert.equal(unstamped.since, iso(T0 - 300 * MIN), 'no stamp: the newest report still ages the fact');
});
