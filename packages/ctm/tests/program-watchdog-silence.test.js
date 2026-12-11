'use strict';

// @test-inputs: ../lib/program/watchdog.js ../lib/program/watchdog-lane-steps.js ../lib/program/watchdog-wiring.js ../lib/program/lane-silence.js ../lib/program/events.js ../lib/program/events-render.js ../lib/program/stage.js ../lib/program/store-read.js ../lib/program/report.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/lifecycle-journal.js ../lib/program/events/

// The silence episode, driven through its PRODUCTION wiring.
//
//   An interrupted lane (stage working/interrupted) → ONE `lane.message {source:'lane_silence',
//          reason:'interrupted'}` on the first tick that sees it, and nothing more until agent progress
//   A silent local lane (stage working or idle, latest report `progress`, nothing in flight) →
//          the nudge at exactly LANE_SILENT_NUDGE_MS, exactly once
//   No agent progress LANE_SILENT_ESCALATE_MS after the nudge → ONE `watchdog.alert:lane_silent`
//          push; agent progress after the nudge → no push at all
//   Each inhibitor alone (waiting_on, landing job, live worker, ledger running) → no nudge and
//          no alert; a NON-TERMINAL worker row whose session is gone does NOT inhibit (the incident)
//   A PTY repaint, an input stamp and CTM's own nudge DELIVERY all leave the episode running
//   A `ready`/`blocked`/`failed` latest report, or one with a question → no silence action
//   The nudge text and the rendered `lane_silent` line name no machine, no session and no owner
//   CTM_LANE_SILENCE=0 → the step does nothing at all
//
// The four production readers (`createAgentActivityMsFor`, `createLiveWorkerIdsFor`,
// `createLedgerRunningFor`, `lastLaneSilenceAtMs`) get their own unit block: their rules are the reason
// the episode behaves as it does, and a fake would prove nothing about them.
//
// Tier: unit. The watchdog runs through its real entry point (`createWatchdog#tickOnce`) over an
// in-memory better-sqlite3 handle and the real program store, with a fake clock and fake platform
// readers. No port, no child process, no `require('../db')`. process.env is written inside the one test
// that needs it and restored in a `finally` (H-rules: never at module top level).

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { recordReport } = require('../lib/program/report');
const { createWatchdog, createLaneCloseSteps } = require('../lib/program/watchdog');
const { createEventRouter } = require('../lib/program/events');
// The REAL ledger, so the reader is driven by the evidence kinds that actually move its stamps.
const { SessionStatusLedger, EVIDENCE, AGENT_OUTPUT } = require('../lib/session-status-ledger');
const { eventLine } = require('../lib/program/events-render');
const { LANE_SILENT_NUDGE_MS, LANE_SILENT_ESCALATE_MS } = require('../lib/program/lane-silence');
// The receipt writer/reader under test (`laneSilenceReceiptPath`/`readLaneSilenceDecision`), so the
// assertions below read back through the same rule the step's transition check uses.
const {
  laneSilenceNudgeText, laneSilenceReceiptPath, readLaneSilenceDecision,
} = require('../lib/program/watchdog-lane-steps');
const {
  createAgentActivityMsFor, createLiveWorkerIdsFor, createLedgerRunningFor, lastLaneSilenceAtMs,
  laneSilenceNudgeDelivery,
} = require('../lib/program/watchdog-wiring');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const LANE = 'sess-lane-1';
const T0 = Date.parse('2026-11-16T04:02:15.000Z');
const MIN = 60_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

// --- fixtures -------------------------------------------------------------------------------------

/** The in-memory handle, the real program store, and the `worker_sessions` table the live-worker check reads. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec('CREATE TABLE IF NOT EXISTS worker_sessions ('
    + 'ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, terminal_status TEXT, terminal_at TEXT)');
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  return { db, store, mutate };
}

function addProgram(w, slug) {
  return w.mutate('programCreate', {
    slug, title: slug, emCtmSessionId: EM, charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(T0),
  }).id;
}

function addLane(w, programId, { slug, ctmSessionId = LANE, machineId = '', waitingOn = null } = {}) {
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId,
    machineId: machineId === '' ? undefined : machineId,
    waitingOnJson: waitingOn === null ? undefined : waitingOn,
    createdAt: iso(T0),
  }).ticket_id;
  w.mutate('programMemberUpsert', { ctmSessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
  return ticketId;
}

function report(w, {
  at, state = 'progress', summary = 'working', question = null, defaultChoice = null,
  waitingOn = null, landingJobId = null,
}) {
  return recordReport(
    {
      ctmSessionId: LANE, state, summary, question, default: defaultChoice,
      waiting_on: waitingOn, landing_job_id: landingJobId,
    },
    { db: w.db, mutate: w.mutate, now: () => new Date(at) },
  );
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => new Date(clock.t);
  clock.set = (ms) => { clock.t = ms; return clock.t; };
  clock.advance = (ms) => { clock.t += ms; return clock.t; };
  return clock;
}

/** The REAL event router: the escalation receipt is the durable program_events row. */
function makeRouter(w, clock) {
  return createEventRouter({
    store: w.mutate, db: w.db, now: () => clock.t,
    sessionAlive: () => true, isIdle: () => true, env: {}, submit: async () => ({ ok: true }),
  });
}

// --- fixtures: the decision receipt ----------------------------------------------------------

// One temp directory per test FILE for every receipt this file's steps write (removed by the `test.after`
// below). A real run's receipts land in `<dataDir>/logs/lane-silence`; a test run must not leave
// droppings there, so the path is injected everywhere — including into the production wiring.
const RECEIPT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-silence-receipts-'));
const RECEIPT_DIRS = [];
test.after(() => {
  for (const dir of [RECEIPT_ROOT, ...RECEIPT_DIRS]) fs.rmSync(dir, { recursive: true, force: true });
});

/** The receipt path dep: one JSONL per ticket, in `dir` (the step's own default is `laneSilenceReceiptPath`). */
function receiptPathIn(dir) {
  return (lane) => path.join(dir, `${lane.ticketId}.jsonl`);
}

/** A fresh temp directory for one test's receipts, removed with the file's other fixtures. */
function receiptDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-silence-'));
  RECEIPT_DIRS.push(dir);
  return dir;
}

/** The lane row the step is driven with (the fields the decision reads, none of the rest). */
function laneRowOf(ticketId, programId, extra = {}) {
  return { ticketId, slug: 'lane-one', programId, ctmSessionId: LANE, machineId: '', ...extra };
}

/**
 * The silence step over injected deps — the same shape the step-contract tests above use, plus the
 * receipt path. Every reader is a fake except the receipt writer, which is the real one over a temp dir.
 */
function silenceSteps(w, over = {}, dir = RECEIPT_ROOT) {
  return createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    sendAlert: async () => true,
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: () => null,
    inFlightLandingJob: () => null,
    readLandingJob: null,
    enqueueProgramEvent: async () => 41,
    laneSilenceReceiptPath: receiptPathIn(dir),
    log: { info: () => {}, error: () => {} },
    ...over,
  });
}

function receiptLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** A watchdog over the PRODUCTION silence readers; only the platform facts are fakes. */
function makeWatchdog(w, clock, over = {}) {
  const getSession = over.getSession || (() => null);
  const watchdog = createWatchdog({
    db: w.db,
    // Nothing this file drives may write a decision receipt outside its own temp directory — the
    // production default (`<dataDir>/logs/lane-silence`) is pinned by the path test, which never writes.
    laneSilenceReceiptPath: over.laneSilenceReceiptPath || receiptPathIn(RECEIPT_ROOT),
    store: (op, args) => w.store.mutate(op, args),
    router: over.router || makeRouter(w, clock),
    now: clock.now,
    lastActivityAt: over.lastActivityAt || (() => null),
    readLandingJob: over.readLandingJob || null,
    laneLiveness: over.laneLiveness || (() => ({ state: 'live' })),
    sessionStatusFor: over.sessionStatusFor || (() => 'idle'),
    agentActivityMsFor: over.agentActivityMsFor
      || createAgentActivityMsFor({ getSession, statusLedgerVerdict: over.statusLedgerVerdict || null }),
    liveWorkerIdsFor: over.liveWorkerIdsFor || createLiveWorkerIdsFor({ db: () => w.db, getSession }),
    ledgerRunningFor: over.ledgerRunningFor || (() => false),
    lastLaneSilenceAtMs: over.lastLaneSilenceAtMs || lastLaneSilenceAtMs,
    laneSilenceNudgeDelivery: over.laneSilenceNudgeDelivery || laneSilenceNudgeDelivery,
  });
  return { watchdog };
}

function nudgeRows(db, ticketId) {
  return db.prepare(`SELECT * FROM program_events WHERE kind = 'lane.message'
    AND json_extract(payload_json, '$.source') = 'lane_silence'
    AND json_extract(payload_json, '$.ticket_id') = ?`).all(String(ticketId));
}

function alertRows(db, ticketId) {
  return db.prepare(`SELECT * FROM program_events WHERE kind = 'watchdog.alert'
    AND json_extract(payload_json, '$.type') = 'lane_silent'
    AND json_extract(payload_json, '$.ticket_id') = ?`).all(String(ticketId));
}

function payloadOf(row) {
  return JSON.parse(String(row.payload_json));
}

function addWorkerRow(w, workerId, { parent = LANE, terminalStatus = null, terminalAt = null } = {}) {
  w.db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, terminal_status, terminal_at) VALUES (?, ?, ?, ?)')
    .run(workerId, parent, terminalStatus, terminalAt);
}

// --- the four production readers ---------------------------------------------------

test('agentActivityMsFor counts AGENT-authored output only — never PTY output or input', () => {
  const session = {
    status: 'idle', lastPtyActivity: T0 + 9 * MIN, _lastInputTs: T0 + 9 * MIN, lastUserInputAt: T0 + 9 * MIN,
  };
  const reader = createAgentActivityMsFor({
    getSession: () => session,
    statusLedgerVerdict: () => ({
      status: 'idle', lastAgentOutputAt: T0 + 2 * MIN, lastAgentEvidenceAt: T0 + 3 * MIN,
      lastCpuActiveAt: T0 + 8 * MIN, lastUserInputAt: T0 + 9 * MIN, lastPtyActivity: T0 + 9 * MIN,
    }),
  });
  // Audited: the AGENT-OUTPUT stamp is the provably agent-authored one. The wider evidence stamp
  // (T0+3min here, advanced by `process:cpu-active` alone in production) and the CPU/viewer/user stamps
  // are deliberately NOT read — see `createAgentActivityMsFor`'s header and the real-ledger test below.
  assert.equal(reader(LANE), T0 + 2 * MIN, 'the agent-OUTPUT stamp, not the wider evidence stamp');

  // Nothing agent-authored anywhere: the reader answers null, and a repaint cannot invent progress —
  // even when every non-agent stamp is fresh.
  const quiet = createAgentActivityMsFor({
    getSession: () => session,
    statusLedgerVerdict: () => ({
      status: 'idle', lastAgentOutputAt: 0, lastAgentEvidenceAt: T0 + 7 * MIN,
      lastCpuActiveAt: T0 + 8 * MIN, lastViewerOutputAt: T0 + 8 * MIN, lastUserInputAt: T0 + 9 * MIN,
    }),
  });
  assert.equal(quiet(LANE), null);

  // ...and the session's OWN agent fields count when the ledger has no verdict (a mid-teardown read).
  const sessionOnly = createAgentActivityMsFor({
    getSession: () => ({ ...session, lastAgentOutputAt: T0 + 4 * MIN }),
    statusLedgerVerdict: null,
  });
  assert.equal(sessionOnly(LANE), T0 + 4 * MIN);
  assert.equal(createAgentActivityMsFor({ getSession: () => null })(LANE), null);
  assert.equal(createAgentActivityMsFor({ getSession: () => session })(null), null);
});

test('liveWorkerIdsFor = non-terminal row AND the session is still in CTM', () => {
  const w = world();
  addWorkerRow(w, 'w-live');
  addWorkerRow(w, 'w-terminal-status', { terminalStatus: 'report_ready' });
  addWorkerRow(w, 'w-terminal-at', { terminalAt: iso(T0 + MIN) });
  addWorkerRow(w, 'w-gone');
  addWorkerRow(w, 'w-other-parent', { parent: 'sess-other' });
  const sessions = new Map([['w-live', { status: 'running' }], ['w-terminal-status', { status: 'running' }], ['w-terminal-at', { status: 'running' }]]);
  const reader = createLiveWorkerIdsFor({ db: () => w.db, getSession: (id) => sessions.get(id) || null });
  assert.deepEqual(reader(LANE), ['w-live'], 'the dead row (session gone) and both terminal rows are out');
  assert.deepEqual(reader('sess-other'), [], 'that parent has no worker_sessions row');
  // A session that exited/closed is not "in CTM" either.
  sessions.set('w-live', { status: 'exited' });
  assert.deepEqual(reader(LANE), []);
  // An unreadable table is "no worker evidence", never a throw.
  const noTable = createLiveWorkerIdsFor({ db: () => new Database(':memory:'), getSession: () => null });
  assert.deepEqual(noTable(LANE), []);
});

test('ledgerRunningFor is exactly verdict.status === "running"', () => {
  const session = { status: 'idle' };
  const reader = createLedgerRunningFor({
    getSession: () => session,
    statusLedgerVerdict: (s) => ({ status: s.status }),
  });
  session.status = 'running';
  assert.equal(reader(LANE), true);
  session.status = 'idle';
  assert.equal(reader(LANE), false);
  // No reader, no session, a verdict that throws: all "no open turn", never a throw.
  assert.equal(createLedgerRunningFor({ getSession: () => session })(LANE), false);
  assert.equal(createLedgerRunningFor({ getSession: () => null, statusLedgerVerdict: () => ({ status: 'running' }) })(LANE), false);
  assert.equal(createLedgerRunningFor({
    getSession: () => session, statusLedgerVerdict: () => { throw new Error('torn down'); },
  })(LANE), false);
});

test('lastLaneSilenceAtMs reads the newest receipt per kind, with BOUND parameters', () => {
  const w = world();
  const programId = addProgram(w, 'prog-receipts');
  // A ticket id that would break any string-interpolated SQL — the reader binds it.
  const ticketId = addLane(w, programId, { slug: 'lane-one', waitingOn: null });
  const sneaky = `${ticketId}' OR '1'='1`;
  const write = (kind, payload, at) => w.db.prepare(
    'INSERT INTO program_events (program_id, target_ctm_session_id, kind, payload_json, state, next_retry_at_ms, created_at_ms) VALUES (?,?,?,?,?,?,?)',
  ).run(programId, LANE, kind, JSON.stringify(payload), 'pending', at, at);

  assert.equal(lastLaneSilenceAtMs(w.db, ticketId, 'nudge'), null, 'no receipt yet');
  write('lane.message', { source: 'lane_silence', ticket_id: ticketId, reason: 'silent' }, T0 + MIN);
  write('lane.message', { source: 'lane_silence', ticket_id: ticketId, reason: 'interrupted' }, T0 + 3 * MIN);
  write('lane.message', { source: 'lane_silence', ticket_id: sneaky }, T0 + 99 * MIN);
  write('lane.message', { text: 'from your EM' }, T0 + 50 * MIN); // an ordinary lane message
  write('watchdog.alert', { type: 'lane_silent', ticket_id: ticketId }, T0 + 5 * MIN);
  write('watchdog.alert', { type: 'stall', ticket_id: ticketId }, T0 + 80 * MIN);
  assert.equal(lastLaneSilenceAtMs(w.db, ticketId, 'nudge'), T0 + 3 * MIN);
  assert.equal(lastLaneSilenceAtMs(w.db, ticketId, 'escalate'), T0 + 5 * MIN, 'the stall row is not an escalation');
  assert.equal(lastLaneSilenceAtMs(w.db, 'tk-unknown', 'nudge'), null);
  // A database with no program tables is "no receipt", never an error.
  const bare = new Database(':memory:');
  OPEN_DBS.push(bare);
  assert.equal(lastLaneSilenceAtMs(bare, ticketId, 'nudge'), null);
});

test('the readers dispose of their catches: a missing table is expected, any other fault is REPORTED', () => {
  // Both DB readers distinguish the one EXPECTED fault (a database that never ran a program) from a real
  // one: the answer is the same ("no evidence this tick"), but a genuine fault must be visible — a silent
  // [] from `liveWorkerIdsFor` is exactly the shape that would nudge a lane whose worker is running.
  const broken = (message) => ({ prepare: () => { throw new Error(message); } });
  const errors = [];
  const original = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    const workersMissing = createLiveWorkerIdsFor({ db: () => broken('no such table: worker_sessions'), getSession: () => null });
    assert.deepEqual(workersMissing(LANE), [], 'a program-less database has no worker rows');
    assert.deepEqual(errors, [], 'expected: no report for a table that was never created');

    const workersBroken = createLiveWorkerIdsFor({ db: () => broken('database disk image is malformed'), getSession: () => null });
    assert.deepEqual(workersBroken(LANE), [], 'the answer is still "no evidence this tick"');
    assert.equal(errors.length, 1, 'REPORT: a real read fault is logged, never swallowed');
    assert.match(errors[0], /live-worker read failed/);
    assert.match(errors[0], /malformed/);

    errors.length = 0;
    assert.equal(lastLaneSilenceAtMs(broken('SQLITE_IOERR: disk I/O error'), LANE, 'nudge'), null);
    assert.equal(errors.length, 1, 'REPORT: the same rule for the receipt read');
    assert.match(errors[0], /lane-silence receipt read failed/);

    errors.length = 0;
    assert.equal(laneSilenceNudgeDelivery(broken('no such table: program_events'), LANE), null);
    assert.deepEqual(errors, [], 'expected: a program-less database has no nudge rows');
    assert.equal(laneSilenceNudgeDelivery(broken('database disk image is malformed'), LANE), null);
    assert.equal(errors.length, 1, 'REPORT: the same rule for the nudge-delivery read');
    assert.match(errors[0], /lane-silence nudge delivery read failed/);
  } finally {
    console.error = original;
  }
});

// --- An interrupted lane is nudged once -----------------------------------------------------

test('an interrupted lane is nudged on the first tick that sees it — and only once', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  await report(w, { at: T0 });
  const clock = fakeClock(T0 + 5 * MIN);
  const { watchdog } = makeWatchdog(w, clock, { sessionStatusFor: () => 'interrupted' });

  await watchdog.tickOnce();
  const rows = nudgeRows(w.db, ticketId);
  assert.equal(rows.length, 1);
  const payload = payloadOf(rows[0]);
  assert.equal(payload.source, 'lane_silence');
  assert.equal(payload.reason, 'interrupted');
  assert.equal(payload.ticket_id, ticketId);
  assert.match(payload.text, /^A CTM restart cut your turn \(last progress /);
  assert.equal(rows[0].target_ctm_session_id, LANE, 'the nudge goes to the LANE session');
  assert.equal(rows[0].state, 'pending', 'a push fact is due now');

  clock.advance(MIN);
  await watchdog.tickOnce();
  clock.advance(5 * MIN);
  await watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 1, 'later ticks send none until agent progress');
  assert.equal(alertRows(w.db, ticketId).length, 0, 'and the escalation grace has not passed');
});

// --- The silent lane, at the exact threshold ------------------------------------------------

test('a silent lane is nudged at exactly LANE_SILENT_NUDGE_MS, once, in stage working and idle', async () => {
  for (const [status, stageWord] of [['running', 'working'], ['idle', 'idle']]) {
    const w = world();
    const programId = addProgram(w, 'prog-one');
    const ticketId = addLane(w, programId, { slug: 'lane-one' });
    await report(w, { at: T0 });
    const clock = fakeClock(T0 + LANE_SILENT_NUDGE_MS - 1);
    const { watchdog } = makeWatchdog(w, clock, { sessionStatusFor: () => status });

    await watchdog.tickOnce();
    assert.equal(nudgeRows(w.db, ticketId).length, 0, `${stageWord}: 1 ms early is no nudge`);

    clock.set(T0 + LANE_SILENT_NUDGE_MS);
    await watchdog.tickOnce();
    const rows = nudgeRows(w.db, ticketId);
    assert.equal(rows.length, 1, `${stageWord}: the threshold is inclusive`);
    assert.equal(payloadOf(rows[0]).reason, 'silent');
    assert.equal(payloadOf(rows[0]).silence_ms, LANE_SILENT_NUDGE_MS);
    assert.match(payloadOf(rows[0]).text, /^No progress for 20 min and nothing in flight/);

    clock.advance(MIN);
    await watchdog.tickOnce();
    assert.equal(nudgeRows(w.db, ticketId).length, 1, `${stageWord}: exactly once per episode`);
  }
});

// --- The EM's one push ----------------------------------------------------------------------

test('the escalation fires at exactly LANE_SILENT_ESCALATE_MS after the nudge, once', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  await report(w, { at: T0 });
  const nudgedAt = T0 + LANE_SILENT_NUDGE_MS;
  const clock = fakeClock(nudgedAt);
  const { watchdog } = makeWatchdog(w, clock);

  await watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 1);

  clock.set(nudgedAt + LANE_SILENT_ESCALATE_MS - 1);
  await watchdog.tickOnce();
  assert.equal(alertRows(w.db, ticketId).length, 0, '1 ms early is no push');

  clock.set(nudgedAt + LANE_SILENT_ESCALATE_MS);
  await watchdog.tickOnce();
  const alerts = alertRows(w.db, ticketId);
  assert.equal(alerts.length, 1, 'the grace is inclusive');
  const payload = payloadOf(alerts[0]);
  assert.equal(payload.type, 'lane_silent');
  assert.equal(payload.lane, 'lane-one');
  assert.equal(payload.ticket_id, ticketId);
  assert.equal(payload.nudged_at, iso(nudgedAt));
  assert.equal(payload.reason, 'silent');
  assert.equal(alerts[0].target_ctm_session_id, EM, 'the push goes to the program EM');

  clock.advance(30 * MIN);
  await watchdog.tickOnce();
  assert.equal(alertRows(w.db, ticketId).length, 1, 'one push per episode');
  assert.equal(nudgeRows(w.db, ticketId).length, 1);
});

test('agent progress after the nudge means no escalation at all', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  await report(w, { at: T0 });
  const nudgedAt = T0 + LANE_SILENT_NUDGE_MS;
  const clock = fakeClock(nudgedAt);
  const { watchdog } = makeWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 1);

  // The lane answers 5 min after the nudge: the episode is over and no EM push is owed.
  clock.set(nudgedAt + 5 * MIN);
  await report(w, { at: clock.t });
  clock.set(nudgedAt + LANE_SILENT_ESCALATE_MS + 5 * MIN);
  await watchdog.tickOnce();
  assert.equal(alertRows(w.db, ticketId).length, 0);
  assert.equal(nudgeRows(w.db, ticketId).length, 1, 'a nudge 15 min ago is not a 20 min silence');
});

// --- The inhibitors ------------------------------------------------------------------------

test('a declared wait, an in-flight landing job, a live worker or a running ledger inhibit', async () => {
  // (a) a valid waiting_on on the lane itself. (The report producer clears the lane's wait on a
  // non-`waiting` report — report.js:356 — so the wait is written AFTER the report, as an EM would.)
  const waiting = world();
  const waitingProgram = addProgram(waiting, 'prog-wait');
  const waitingTicket = addLane(waiting, waitingProgram, { slug: 'lane-wait' });
  await report(waiting, { at: T0 });
  waiting.mutate('programLaneUpdate', {
    ticketId: waitingTicket,
    waitingOnJson: JSON.stringify({ kind: 'worker', ctm_session_id: 'sess-w-1' }),
    updatedAt: iso(T0),
  });
  const waitingClock = fakeClock(T0 + 25 * MIN);
  await makeWatchdog(waiting, waitingClock).watchdog.tickOnce();
  assert.equal(nudgeRows(waiting.db, waitingTicket).length, 0, 'a wait has its own alert');
  assert.equal(alertRows(waiting.db, waitingTicket).length, 0);

  // ...and the same for a wait carried by the latest REPORT (stage `waiting` is not a silent stage
  // either — one rule, two spellings of it).
  const reportWait = world();
  const reportWaitProgram = addProgram(reportWait, 'prog-wait-report');
  const reportWaitTicket = addLane(reportWait, reportWaitProgram, { slug: 'lane-wait-report' });
  await report(reportWait, {
    at: T0, state: 'waiting', waitingOn: { kind: 'worker', ctm_session_id: 'sess-w-1' },
  });
  const reportWaitClock = fakeClock(T0 + 25 * MIN);
  await makeWatchdog(reportWait, reportWaitClock).watchdog.tickOnce();
  assert.equal(nudgeRows(reportWait.db, reportWaitTicket).length, 0);

  // (b) the latest report names a landing job that is still queued.
  const landing = world();
  const landingProgram = addProgram(landing, 'prog-land');
  const landingTicket = addLane(landing, landingProgram, { slug: 'lane-land' });
  await report(landing, { at: T0, landingJobId: 'job-1' });
  const landingClock = fakeClock(T0 + 25 * MIN);
  await makeWatchdog(landing, landingClock, {
    readLandingJob: () => ({ id: 'job-1', state: 'running', timestamps: {} }),
  }).watchdog.tickOnce();
  assert.equal(nudgeRows(landing.db, landingTicket).length, 0, 'a submitted job is not silence');

  // (c) a worker row that is non-terminal AND whose session is still in CTM.
  const worker = world();
  const workerProgram = addProgram(worker, 'prog-work');
  const workerTicket = addLane(worker, workerProgram, { slug: 'lane-work' });
  await report(worker, { at: T0 });
  addWorkerRow(worker, 'w-live');
  const workerClock = fakeClock(T0 + 25 * MIN);
  await makeWatchdog(worker, workerClock, {
    getSession: (id) => (id === 'w-live' ? { status: 'running' } : null),
  }).watchdog.tickOnce();
  assert.equal(nudgeRows(worker.db, workerTicket).length, 0);

  // (d) the lane's own ledger verdict is `running`.
  const running = world();
  const runningProgram = addProgram(running, 'prog-run');
  const runningTicket = addLane(running, runningProgram, { slug: 'lane-run' });
  await report(running, { at: T0 });
  const runningClock = fakeClock(T0 + 25 * MIN);
  await makeWatchdog(running, runningClock, {
    ledgerRunningFor: () => true, sessionStatusFor: () => 'running',
  }).watchdog.tickOnce();
  assert.equal(nudgeRows(running.db, runningTicket).length, 0);
});

test('a NON-TERMINAL worker row whose session is gone does NOT inhibit (the incident)', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  await report(w, { at: T0 });
  addWorkerRow(w, 'w-dead'); // non-terminal status, no terminal_at, and its session is NOT in CTM
  const clock = fakeClock(T0 + 25 * MIN);
  const { watchdog } = makeWatchdog(w, clock, { getSession: () => null });
  await watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 1, 'a dead worker row must not silence the lane forever');
});

// --- Paint and delivery are not progress ---------------------------------------------------

test('against the REAL ledger, a repaint / CTM input / CPU sample never advances agentActivityMsFor', () => {
  // The audit, pinned: the reader must count the ledger's AGENT-OUTPUT stamp (`lastAgentOutputAt`,
  // written only for `agent:transcript` / `agent:output` / `agent:busy-line`) and must NOT count the
  // wider `lastAgentEvidenceAt`, which `process:cpu-active` alone advances. Driving the REAL
  // SessionStatusLedger is the point: a fake verdict object would prove nothing about which evidence
  // kinds move which stamp.
  const ledger = new SessionStatusLedger({ sessionId: LANE, providerId: 'claude-code', now: T0 });
  const session = { status: 'idle', _statusLedger: ledger };
  const reader = createAgentActivityMsFor({
    getSession: () => session,
    statusLedgerVerdict: (s, at) => s._statusLedger.verdict(at),
  });

  // 1. the model writes words (the transcript grew): that IS progress.
  ledger.record(EVIDENCE.AGENT_TRANSCRIPT_GROWTH, { at: T0, source: 'transcript-growth' });
  assert.equal(reader(LANE), T0);

  // 2. a browser attach repaints the terminal — viewer output is not agent progress.
  ledger.record(EVIDENCE.VIEWER_OUTPUT, { at: T0 + MIN, source: 'attach' });
  assert.equal(reader(LANE), T0, 'a repaint is not progress');

  // 3. CTM types into the session (the nudge's own delivery path is an input echo) — not progress.
  ledger.record(EVIDENCE.USER_INPUT, { at: T0 + 2 * MIN, source: 'ctm-input' });
  assert.equal(reader(LANE), T0, 'CTM-typed input is not progress');
  ledger.record(EVIDENCE.USER_SUBMIT, { at: T0 + 2 * MIN + 1000, source: 'ctm-submit' });
  assert.equal(reader(LANE), T0);

  // 4. PROCESS CPU ALONE, inside an open authoritative turn (the shape the ledger really stamps):
  //    the WIDE stamp moves and the narrow one must not — this is the narrowing the audit bought.
  ledger.record(EVIDENCE.AGENT_TURN_START, { at: T0 + 3 * MIN, source: 'hook-start' });
  ledger.record(EVIDENCE.PROCESS_CPU_ACTIVE, {
    at: T0 + 4 * MIN, source: 'process:cpu-active', meta: { intervalMs: 10_000, deltaMs: 5_000 },
  });
  const wide = ledger.verdict(T0 + 5 * MIN);
  assert.equal(wide.lastAgentEvidenceAt, T0 + 4 * MIN, 'the wider stamp DID move on a CPU sample');
  assert.equal(reader(LANE), T0,
    'neither the turn-start nor the CPU sample is agent OUTPUT — the CPU sample must not end an episode');

  // 5. ...and a real agent word moves it again.
  ledger.record(EVIDENCE.AGENT_BUSY_LINE, { at: T0 + 6 * MIN, source: 'pty-busy-status' });
  assert.equal(reader(LANE), T0 + 6 * MIN, 'a live busy line is agent output (the one PTY-shaped source left)');
  // `agent:output` — classified words — is the other one.
  ledger.record(AGENT_OUTPUT, { at: T0 + 7 * MIN, source: 'pty' });
  assert.equal(reader(LANE), T0 + 7 * MIN);

  // 6. A session with no ledger verdict at all answers null (unknown, never a fabricated stamp).
  assert.equal(createAgentActivityMsFor({ getSession: () => ({ status: 'idle' }) })(LANE), null);
});

test('a PTY repaint, an input stamp and CTM\'s own nudge delivery do not end the episode', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  await report(w, { at: T0 });
  const session = { status: 'idle' };
  const clock = fakeClock(T0 + 25 * MIN);
  const { watchdog } = makeWatchdog(w, clock, {
    getSession: () => session,
    // The platform activity reader ages on DOES see the repaint — the silence reader must not.
    lastActivityAt: () => clock.t,
    statusLedgerVerdict: () => ({ status: 'idle', lastAgentOutputAt: 0, lastAgentEvidenceAt: 0 }),
  });

  // A restore repaint and a browser attach right now: the PTY and input stamps move, the episode does not.
  session.lastPtyActivity = clock.t;
  session._lastInputTs = clock.t;
  session.lastUserInputAt = clock.t;
  await watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 1, 'the lane is still silent — paint is not progress');

  // CTM's own nudge is DELIVERED to the lane session; that delivery is not progress either.
  w.db.prepare("UPDATE program_events SET state = 'delivered', delivered_at_ms = ? WHERE kind = 'lane.message'").run(clock.t);
  session.lastPtyActivity = clock.t + MIN;
  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 1);
  assert.equal(alertRows(w.db, ticketId).length, 0, 'and its escalation is still 9 min away');
});

// --- The EM's own rows ---------------------------------------------------------------------

test('a ready / blocked / failed report, or one with a question, produces NO silence action', async () => {
  for (const [state, question] of [['ready', null], ['blocked', null], ['failed', null], ['progress', 'which branch?']]) {
    const w = world();
    const programId = addProgram(w, 'prog-one');
    const ticketId = addLane(w, programId, { slug: 'lane-one' });
    await report(w, { at: T0, state, question, defaultChoice: question ? 'proceed on main' : null });
    const clock = fakeClock(T0 + 60 * MIN);
    const { watchdog } = makeWatchdog(w, clock, { sessionStatusFor: () => 'idle' });
    await watchdog.tickOnce();
    assert.equal(nudgeRows(w.db, ticketId).length, 0, `${state}/${question || 'no question'}: no nudge`);
    assert.equal(alertRows(w.db, ticketId).length, 0, `${state}/${question || 'no question'}: no alert`);
  }
});

// --- The flag --------------------------------------------------------------------------------

test('CTM_LANE_SILENCE=0 makes the silence step do nothing at all', async () => {
  const saved = process.env.CTM_LANE_SILENCE;
  try {
    const w = world();
    const programId = addProgram(w, 'prog-one');
    const ticketId = addLane(w, programId, { slug: 'lane-one' });
    await report(w, { at: T0 });
    const clock = fakeClock(T0 + 60 * MIN);
    // An interrupted lane 60 min silent would nudge AND escalate with the flag on.
    const { watchdog } = makeWatchdog(w, clock, { sessionStatusFor: () => 'interrupted' });
    process.env.CTM_LANE_SILENCE = '0';
    await watchdog.tickOnce();
    assert.equal(nudgeRows(w.db, ticketId).length, 0);
    assert.equal(alertRows(w.db, ticketId).length, 0);

    // The same watchdog with the flag back on nudges — proof the switch is read at CALL time.
    delete process.env.CTM_LANE_SILENCE;
    await watchdog.tickOnce();
    assert.equal(nudgeRows(w.db, ticketId).length, 1);
  } finally {
    if (saved === undefined) delete process.env.CTM_LANE_SILENCE;
    else process.env.CTM_LANE_SILENCE = saved;
  }
});

// --- the step's own contract over injected deps ----------------------------------------------------

test('silenceStep: the nudge payload and the alert payload are the intended shapes', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  const sent = [];
  const enqueued = [];
  const steps = createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    sendAlert: async (pid, alert) => { sent.push({ pid, alert }); return true; },
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: () => null,
    inFlightLandingJob: () => null,
    readLandingJob: null,
    enqueueProgramEvent: async (store, pid, target, kind, payload, at) => {
      enqueued.push({ store: typeof store, pid, target, kind, payload, at });
      return 41;
    },
    log: { info: () => {}, error: () => {} },
  });

  // 1. the silent nudge
  const lane = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
  const laneRow = {
    ticketId, slug: 'lane-one', programId, ctmSessionId: LANE, machineId: '',
  };
  assert.equal(await steps.silenceStep(laneRow, { stage: 'working' }, [], T0 + 25 * MIN), 'nudge');
  assert.equal(enqueued.length, 1);
  assert.deepEqual(
    { pid: enqueued[0].pid, target: enqueued[0].target, kind: enqueued[0].kind, at: enqueued[0].at },
    { pid: programId, target: LANE, kind: 'lane.message', at: T0 + 25 * MIN },
  );
  assert.deepEqual(enqueued[0].payload, {
    text: 'No progress for 25 min and nothing in flight (no live worker, landing job or declared wait). '
      + 'Continue the task, or report your state with program_report.',
    source: 'lane_silence',
    reason: 'silent',
    ticket_id: ticketId,
    silence_ms: 25 * MIN,
    since: iso(T0),
  });

  // 2. the escalation — its `nudged_at` is the nudge's own row time, and it carries no session/machine.
  const nudgedAtMs = T0 + 25 * MIN;
  const escalating = createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    sendAlert: async (pid, alert) => { sent.push({ pid, alert }); return true; },
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: (db, t, which) => (which === 'nudge' ? nudgedAtMs : null),
    inFlightLandingJob: () => null,
    readLandingJob: null,
    enqueueProgramEvent: async () => 42,
    log: { info: () => {}, error: () => {} },
  });
  const at = nudgedAtMs + LANE_SILENT_ESCALATE_MS;
  assert.equal(await escalating.silenceStep(laneRow, { stage: 'working' }, [], at), 'escalate');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].pid, programId);
  assert.deepEqual(sent[0].alert, {
    type: 'lane_silent',
    lane: 'lane-one',
    ticket_id: ticketId,
    silence_ms: at - T0,
    nudged_at: iso(nudgedAtMs),
    reason: 'silent',
  });
  assert.ok(lane, 'the fixture lane row exists');
});

test('silenceStep: no door / no sink / a refused sink change nothing else, and never throw', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  const laneRow = { ticketId, slug: 'lane-one', programId, ctmSessionId: LANE, machineId: '' };
  const base = {
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: () => null,
    log: { info: () => {}, error: () => {} },
  };
  const at = T0 + 25 * MIN;

  // No program-event door: the step answers 'none' and writes nothing.
  const noDoor = createLaneCloseSteps({ ...base, sendAlert: async () => true });
  assert.equal(await noDoor.silenceStep(laneRow, { stage: 'working' }, [], at), 'none');
  assert.equal(nudgeRows(w.db, ticketId).length, 0);

  // No alert sink: the escalation is not attempted and nothing throws. (The nudge receipt is LATER than
  // the episode's start, so this tick is the escalation phase, not the nudge one.)
  const noSink = createLaneCloseSteps({
    ...base, lastLaneSilenceAtMs: () => T0 + 25 * MIN, enqueueProgramEvent: async () => 1,
  });
  assert.equal(await noSink.silenceStep(laneRow, { stage: 'working' }, [], T0 + 45 * MIN), 'none');

  // A reader that throws is "no evidence", never a dead tick.
  const throwing = createLaneCloseSteps({
    ...base,
    agentActivityMsFor: () => { throw new Error('torn down'); },
    liveWorkerIdsFor: () => { throw new Error('no table'); },
    sendAlert: async () => true,
    enqueueProgramEvent: async () => 1,
  });
  assert.equal(await throwing.silenceStep(laneRow, { stage: 'working' }, [], at), 'none',
    'no measurable silence → no nudge');
});

// --- The texts ------------------------------------------------------------------------------

test('the nudge texts and the rendered lane_silent line name no machine, session or owner', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  const at = T0 + 30 * MIN;
  const nudgePayload = {
    text: laneSilenceNudgeText('interrupted', { silenceMs: 5 * MIN, sinceIso: iso(T0), atIso: iso(at) }),
    source: 'lane_silence', reason: 'interrupted', ticket_id: ticketId, silence_ms: 5 * MIN, since: iso(T0),
  };
  const silentText = laneSilenceNudgeText('silent', { silenceMs: 25 * MIN, sinceIso: iso(T0), atIso: iso(at) });
  const alertLine = eventLine({
    id: 1, programId, targetCtmSessionId: EM, kind: 'watchdog.alert',
    payload: { type: 'lane_silent', lane: 'lane-one', ticket_id: ticketId, silence_ms: 30 * MIN, nudged_at: iso(T0 + LANE_SILENT_NUDGE_MS), reason: 'silent' },
  });
  for (const text of [nudgePayload.text, silentText, alertLine]) {
    for (const forbidden of [LANE, EM, ticketId, 'sess-', 'machine', 'localhost', process.env.USER || 'ownername']) {
      if (!forbidden) continue;
      assert.equal(text.includes(String(forbidden)), false, `"${text}" must not contain ${forbidden}`);
    }
  }
  assert.match(nudgePayload.text, /^A CTM restart cut your turn \(last progress 2026-11-16T04:02:15\.000Z\)/);
  assert.match(silentText, /^No progress for 25 min and nothing in flight/);
  assert.match(alertLine, /^watchdog: lane lane-one has made no progress for 30 min with nothing in flight; CTM nudged it at /);
});

// --- The DECISION RECEIPT ------------------------

// The post-mortem question — "why did no nudge fire?" — has no answer in the store today:
// `decideLaneSilence` computes a precise reason on every call and `silenceStep` threw it away. These
// tests pin the remedy: the anomalous `'none'` (a nudge ALREADY DUE and held back) is written to a
// JSONL receipt beside the data dir, once per reason transition, and the step's answer is unchanged.

test('a due nudge held back past its line records the INHIBITOR\'s own reason', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  const at = T0 + 25 * MIN;
  const readyReport = { state: 'ready', at: iso(T0) };

  // Every clause of `decideLaneSilence` that answers `none` WITH a measurable silence at or past the
  // 20 min line. These inhibitors are the ones the post-mortem's lane hit; `person` and `stage` are
  // the other two "we know why, and it is not `silent`" answers.
  const cases = [
    ['in_flight:waiting_on', { lane: { waitingOn: { kind: 'worker', ctm_session_id: 'sess-w-1' } } }],
    ['in_flight:landing_job', { over: { inFlightLandingJob: () => 'job-1' } }],
    ['in_flight:worker', { over: { liveWorkerIdsFor: () => ['w-live'] } }],
    ['in_flight:running', { over: { ledgerRunningFor: () => true } }],
    ['person', { reports: [readyReport] }],
    ['stage', { stage: { stage: 'review' } }],
  ];

  for (const [reason, spec] of cases) {
    const dir = receiptDir();
    const filePath = path.join(dir, `${ticketId}.jsonl`);
    const lane = laneRowOf(ticketId, programId, spec.lane || {});
    const steps = silenceSteps(w, spec.over || {}, dir);
    // The answer is still exactly `'none'`, whatever was recorded.
    assert.equal(await steps.silenceStep(lane, spec.stage || { stage: 'working' }, spec.reports || [], at),
      'none', `${reason}: the step's answer is unchanged`);
    // And the reason ON DISK names the clause that held the nudge back — not "some row exists".
    const last = readLaneSilenceDecision(filePath);
    assert.ok(last, `${reason}: a receipt was written`);
    assert.equal(last.reason, reason, `${reason}: the receipt names the inhibitor`);
    assert.equal(last.silence_ms, 25 * MIN);
    assert.equal(last.since, iso(T0));
    assert.equal(last.stage, spec.stage ? spec.stage.stage : 'working');
    assert.equal(last.ticket_id, ticketId);
    assert.equal(last.program_id, programId);
    assert.equal(last.slug, 'lane-one');
    assert.equal(last.at, iso(at));
    assert.deepEqual(receiptLines(filePath).length, 1, `${reason}: exactly one row`);
  }
});

test('an unchanged reason writes nothing; a TRANSITION writes one row; a repeat writes nothing', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  const dir = receiptDir();
  const filePath = path.join(dir, `${ticketId}.jsonl`);
  const lane = laneRowOf(ticketId, programId);

  // Ten ticks, all held back by the SAME inhibitor: one row, not ten. (A row per tick per lane is
  // 1,440/lane/day — the unread store this post-mortem is about, recreated in the instrumentation.)
  const landing = silenceSteps(w, { inFlightLandingJob: () => 'job-1' }, dir);
  for (let tick = 0; tick < 10; tick += 1) {
    assert.equal(await landing.silenceStep(lane, { stage: 'working' }, [], T0 + (25 + tick) * MIN), 'none');
  }
  assert.deepEqual(receiptLines(filePath).map((row) => row.reason), ['in_flight:landing_job']);

  // The inhibitor CHANGES (the job lands, the worker takes over): that transition is news, so it is one
  // more row — read back through the same reader the step's transition check uses.
  const worker = silenceSteps(w, { liveWorkerIdsFor: () => ['w-live'] }, dir);
  assert.equal(await worker.silenceStep(lane, { stage: 'working' }, [], T0 + 40 * MIN), 'none');
  assert.deepEqual(receiptLines(filePath).map((row) => row.reason),
    ['in_flight:landing_job', 'in_flight:worker']);

  // ...and the new reason repeated is still not news: identical consecutive rows are impossible.
  assert.equal(await worker.silenceStep(lane, { stage: 'working' }, [], T0 + 41 * MIN), 'none');
  assert.equal(receiptLines(filePath).length, 2);

  // The nudge itself is recorded too — as the escalation phase (`nudged`), which is what a lane whose
  // nudge DID fire looks like from here. It is a different reason, so it is a different row.
  const nudged = silenceSteps(w, { lastLaneSilenceAtMs: (db, t, which) => (which === 'nudge' ? T0 + 21 * MIN : null) }, dir);
  assert.equal(await nudged.silenceStep(lane, { stage: 'working' }, [], T0 + 25 * MIN), 'none');
  assert.deepEqual(receiptLines(filePath).map((row) => row.reason),
    ['in_flight:landing_job', 'in_flight:worker', 'nudged']);
});

test('below the nudge line, or on a tick that DID nudge, nothing is recorded', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  const dir = receiptDir();
  const filePath = path.join(dir, `${ticketId}.jsonl`);
  const lane = laneRowOf(ticketId, programId);

  // 19 min silent, inhibitor present: `'none'` is the EXPECTED answer below the line and earns no row.
  const held = silenceSteps(w, { inFlightLandingJob: () => 'job-1' }, dir);
  assert.equal(await held.silenceStep(lane, { stage: 'working' }, [], T0 + 19 * MIN), 'none');
  assert.equal(fs.existsSync(filePath), false, 'below the line: no receipt at all');

  // The tick that NUDGES writes the nudge row through the program door — not a decision receipt.
  const silent = silenceSteps(w, {}, dir);
  assert.equal(await silent.silenceStep(lane, { stage: 'idle' }, [], T0 + 25 * MIN), 'nudge');
  assert.equal(fs.existsSync(filePath), false, 'a nudge is not a decision receipt');

  // A lane with no measurable silence (`silenceMs === null`) is not this case either.
  const unknown = silenceSteps(w, { agentActivityMsFor: () => null, inFlightLandingJob: () => 'job-1' }, dir);
  assert.equal(await unknown.silenceStep(lane, { stage: 'working' }, [], T0 + 25 * MIN), 'none');
  assert.equal(fs.existsSync(filePath), false, 'no measurable silence: no receipt');
});

test('the receipt is NOT a program event — no delivery row, no wake, no rendered line', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  const dir = receiptDir();
  const filePath = path.join(dir, `${ticketId}.jsonl`);

  const held = silenceSteps(w, { inFlightLandingJob: () => 'job-1' }, dir);
  assert.equal(await held.silenceStep(laneRowOf(ticketId, programId), { stage: 'working' }, [], T0 + 25 * MIN), 'none');

  // The record exists...
  assert.equal(readLaneSilenceDecision(filePath).reason, 'in_flight:landing_job');
  // ...and the delivery machinery never saw it: no `program_events` row of ANY kind for this ticket, so
  // no claim can deliver it, no `lane.message` dedup can read it, and `eventLine` never renders it.
  assert.equal(nudgeRows(w.db, ticketId).length, 0);
  assert.equal(alertRows(w.db, ticketId).length, 0);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n, 0);
});

test('an unwritable receipt store answers "none" and never throws; a missing file reads as null', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  const dir = receiptDir();
  const lane = laneRowOf(ticketId, programId);

  // A receipt path whose PARENT is a regular file: `mkdirSync` refuses, the appender answers false, and
  // the step still returns `'none'` ("recorded nothing", never a failed tick).
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not a directory\n');
  const unwritable = createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    sendAlert: async () => true,
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: () => null,
    inFlightLandingJob: () => 'job-1',
    readLandingJob: null,
    enqueueProgramEvent: async () => 41,
    laneSilenceReceiptPath: () => path.join(blocker, 'nested', `${ticketId}.jsonl`),
    log: { info: () => {}, error: () => {} },
  });
  assert.equal(await unwritable.silenceStep(lane, { stage: 'working' }, [], T0 + 25 * MIN), 'none');
  assert.equal(fs.existsSync(path.join(blocker, 'nested')), false);

  // A missing file, a directory, and a non-string path all read as "nothing recorded".
  assert.equal(readLaneSilenceDecision(path.join(dir, 'never-written.jsonl')), null);
  assert.equal(readLaneSilenceDecision(dir), null);
  assert.equal(readLaneSilenceDecision(null), null);

  // ...and a step whose receipt path refuses outright still answers `'none'` and writes nothing.
  const refusing = createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    sendAlert: async () => true,
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: () => null,
    inFlightLandingJob: () => 'job-1',
    readLandingJob: null,
    enqueueProgramEvent: async () => 41,
    laneSilenceReceiptPath: () => { throw new Error('no path today'); },
    log: { info: () => {}, error: () => {} },
  });
  assert.equal(await refusing.silenceStep(lane, { stage: 'working' }, [], T0 + 25 * MIN), 'none');
});

test('production wiring: the tick records the reason the real readers produced', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  const dir = receiptDir();
  await report(w, { at: T0 });

  // The lane's own ledger verdict is `running` — the exact shape of the post-mortem lane.
  const clock = fakeClock(T0 + 25 * MIN);
  const { watchdog } = makeWatchdog(w, clock, {
    ledgerRunningFor: () => true, sessionStatusFor: () => 'running', laneSilenceReceiptPath: receiptPathIn(dir),
  });
  await watchdog.tickOnce();

  assert.equal(nudgeRows(w.db, ticketId).length, 0, 'the inhibitor still holds the nudge back');
  const last = readLaneSilenceDecision(path.join(dir, `${ticketId}.jsonl`));
  assert.equal(last.reason, 'in_flight:running', 'the post-mortem question is answerable from the receipt');
  assert.equal(last.silence_ms, 25 * MIN);
  assert.equal(last.ticket_id, ticketId);
});

test('path: one JSONL per ticket, under the data dir, relocatable by env, never steering the path', () => {
  const saved = process.env.CTM_LANE_SILENCE_RECEIPT_DIR;
  try {
    // The production default: beside the data dir, named by the ticket id.
    const fallback = laneSilenceReceiptPath({ ticketId: 'T-1' });
    assert.equal(path.basename(fallback), 'T-1.jsonl');
    assert.equal(path.basename(path.dirname(fallback)), 'lane-silence');
    assert.equal(path.basename(path.dirname(path.dirname(fallback))), 'logs');

    // A ticket id is an opaque board string: it may not escape the directory (RFC 5737 host, no real one).
    const evil = laneSilenceReceiptPath({ ticketId: '../../192.0.2.7/../etc/passwd' });
    assert.equal(path.dirname(evil), path.dirname(laneSilenceReceiptPath({ ticketId: 'T-1' })));
    assert.equal(path.basename(evil).includes('/'), false);

    // No ticket, no file — "recorded nothing", not a path built from a hole.
    assert.equal(laneSilenceReceiptPath({}), null);
    assert.equal(laneSilenceReceiptPath(null), null);

    // The escape hatch is read at CALL time (the same shape as CTM_RESTART_LEDGER_PATH).
    const dir = receiptDir();
    process.env.CTM_LANE_SILENCE_RECEIPT_DIR = dir;
    assert.equal(laneSilenceReceiptPath({ ticketId: 'T-1' }), path.join(dir, 'T-1.jsonl'));
  } finally {
    if (saved === undefined) delete process.env.CTM_LANE_SILENCE_RECEIPT_DIR;
    else process.env.CTM_LANE_SILENCE_RECEIPT_DIR = saved;
  }
});

// --- The remote-session-freeze follow-up -----------------
// Moved here (from tests/program-watchdog-tick-memo.test.js) so that NO NEW test file reaches
// lib/program/watchdog.js / watchdog-lane-steps.js / watchdog-wiring.js and the hub modules behind them —
// this file already imports all of them. The watchdog's two per-tick memos, so a fact that is program- or
// (ticket, kind)-scoped is computed ONCE per tick.
//
//   One tick, 3 lanes, 1 program: `lastLaneSilenceAtMs` runs ≤ 2 SQL per lane (nudge + escalate),
//          and `escalatedMessageEventIds`'s `watchdog.alert` SELECT runs exactly ONCE (spy on db.prepare).
//   A receipt/alert written by this tick is invalidated/updated so later reads see it; the memo is
//          CLEARED at the start of every tick, so a row inserted BETWEEN ticks is seen by the next tick.

/**
 * The alert sink, wired the way lib/program/events.js#onWatchdogAlert wires it: every alert is recorded
 * AND written as a real `watchdog.alert` program_event, because that row IS the de-dup receipt (see
 * escalatedMessageEventIds in lib/program/watchdog.js). Mirrors program-unacted-lane-message.test.js.
 */
function tmAlertRouter(w) {
  const alerts = [];
  return {
    alerts,
    onWatchdogAlert: async ({ programId, alert }) => {
      alerts.push({ programId, alert });
      const result = await w.mutate('programEventEnqueue', {
        programId,
        targetCtmSessionId: EM,
        kind: 'watchdog.alert',
        payloadJson: JSON.stringify(alert || {}),
        nextRetryAtMs: 0,
        createdAtMs: 0,
      });
      return [result.id];
    },
  };
}

function tmWatchdog(w, clock, over = {}) {
  const router = over.router || tmAlertRouter(w);
  const watchdog = createWatchdog({
    db: w.db,
    store: (op, args) => w.store.mutate(op, args),
    router,
    now: clock.now,
    laneSilenceReceiptPath: receiptPathIn(RECEIPT_ROOT),
    // The lane reads platform-active every tick, so the stall counter never alerts — the ONLY alerts in
    // play are the ones these tests are about.
    lastActivityAt: () => clock.t,
    readLandingJob: null,
    mainDivergence: null,
    hostLoad: null,
    laneLiveness: over.laneLiveness || (() => ({ state: 'live' })),
    sessionStatusFor: over.sessionStatusFor || (() => 'working'),
    agentActivityMsFor: over.agentActivityMsFor || (() => T0),
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: over.lastLaneSilenceAtMs || lastLaneSilenceAtMs,
    env: over.env || {},
  });
  return { watchdog, router };
}

/** Deliver one EM `lane.message` to `sessionId`, at `at`. @returns {number} the event id */
function tmDeliverLaneMessage(w, { sessionId, at }) {
  const { id } = w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: sessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text: 'do the thing', from: EM }), nextRetryAtMs: at, createdAtMs: at,
  });
  w.mutate('programEventSettle', { id: String(id), state: 'delivered', deliveredAtMs: at, nowMs: at });
  return Number(id);
}

/** Write a `watchdog.alert` receipt row naming `unactedEventId` (as the step's own send does). */
function tmRecordEscalationRow(w, unactedEventId) {
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: EM, kind: 'watchdog.alert',
    payloadJson: JSON.stringify({ type: 'unacted_lane_message', unacted_event_id: unactedEventId }),
    nextRetryAtMs: 0, createdAtMs: 0,
  });
}

/** Count the SQL the two memos are about, by wrapping `db.prepare` (own property shadows the prototype). */
function tmSpyOnPrepare(db) {
  const receiptReads = [];
  const escalationScans = [];
  const original = db.prepare.bind(db);
  db.prepare = (sql) => {
    const text = String(sql);
    if (text.includes('max(created_at_ms) AS at') && text.includes("json_extract(payload_json, '$.ticket_id')")) {
      receiptReads.push(text);
    }
    if (text.includes("SELECT payload_json FROM program_events WHERE program_id = ? AND kind = 'watchdog.alert'")) {
      escalationScans.push(text);
    }
    return original(sql);
  };
  return { receiptReads, escalationScans };
}

function tmUnactedAlerts(router) {
  return router.alerts.filter((entry) => entry.alert && entry.alert.type === 'unacted_lane_message');
}

// --- One tick, three lanes, one program -----------------------------------------------------

test('3 lanes of 1 program → lastLaneSilenceAtMs ≤ 2 SQL/lane and ONE watchdog.alert scan', async () => {
  const w = world();
  const clock = fakeClock();
  w.programId = addProgram(w, 'prog-one');
  const sessions = ['sess-tl-1', 'sess-tl-2', 'sess-tl-3'];
  for (const [i, sessionId] of sessions.entries()) addLane(w, w.programId, { slug: `lane-${i + 1}`, ctmSessionId: sessionId });
  // Two lanes carry a delivered, unacted message — so the escalation step (the program-scoped scan) runs.
  tmDeliverLaneMessage(w, { sessionId: sessions[0], at: T0 });
  tmDeliverLaneMessage(w, { sessionId: sessions[1], at: T0 });

  const spy = tmSpyOnPrepare(w.db);
  clock.set(T0 + 31 * MIN);
  const { watchdog } = tmWatchdog(w, clock);
  const summary = await watchdog.tickOnce();

  assert.equal(summary.programs, 1);
  assert.equal(summary.lanes, 3);
  // 2 receipt reads per lane (nudge + escalate) — the memo does not make a lane's OWN pair cheaper, it
  // makes a REPEATED key free; ≤ 6 is the bound.
  assert.ok(spy.receiptReads.length <= 2 * 3, `receipt reads ≤ 6, saw ${spy.receiptReads.length}`);
  assert.equal(spy.receiptReads.length, 6, 'exactly one receipt read per (lane, kind)');
  // The program-scoped scan: once for the whole program, not once per lane (2 lanes had candidates).
  assert.equal(spy.escalationScans.length, 1, 'one watchdog.alert scan for the program');
});

// --- The memo within one tick (direct step) -------------------------------------------------

test('silenceReceiptAt is memoized per (ticket, kind) inside one tick', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-lane-1' });
  const reads = [];
  const steps = createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    sendAlert: async () => true,
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: (db, t, which) => { reads.push(`${t}:${which}`); return null; },
    inFlightLandingJob: () => null,
    readLandingJob: null,
    enqueueProgramEvent: async () => 1,
    log: { info: () => {}, error: () => {} },
  });
  const lane = { ticketId, slug: 'lane-one', programId, ctmSessionId: 'sess-lane-1', machineId: '' };
  const at = T0 + 5 * MIN;

  steps.beginTick();
  await steps.silenceStep(lane, { stage: 'working' }, [], at);
  await steps.silenceStep(lane, { stage: 'working' }, [], at); // SAME tick, same (ticket, kind) keys
  assert.deepEqual(reads, [`${ticketId}:nudge`, `${ticketId}:escalate`], 'each key read once in the tick');

  // A NEW tick re-derives both facts (the memo is exactly one tick long).
  steps.beginTick();
  await steps.silenceStep(lane, { stage: 'working' }, [], at);
  assert.deepEqual(reads, [
    `${ticketId}:nudge`, `${ticketId}:escalate`, `${ticketId}:nudge`, `${ticketId}:escalate`,
  ], 'the third and fourth calls re-read after beginTick');
});

// --- A write this tick INVALIDATES the memo entry -------------------------------------------

test('a nudge written by this tick invalidates its receipt memo entry', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-lane-1' });
  // The durable store the step reads back from: empty until the nudge write lands.
  const written = new Map();
  const reads = [];
  const steps = createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    sendAlert: async () => true,
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: (db, t, which) => { reads.push(`${t}:${which}`); return written.get(`${t}:${which}`) ?? null; },
    inFlightLandingJob: () => null,
    readLandingJob: null,
    enqueueProgramEvent: async (store, pid, target, kind, payload, at) => {
      written.set(`${payload.ticket_id}:nudge`, at); // the row the nudge just wrote
      return 7;
    },
    log: { info: () => {}, error: () => {} },
  });
  const lane = { ticketId, slug: 'lane-one', programId, ctmSessionId: 'sess-lane-1', machineId: '' };
  const at = T0 + LANE_SILENT_NUDGE_MS + MIN;

  steps.beginTick();
  assert.equal(await steps.silenceStep(lane, { stage: 'working' }, [], at), 'nudge');
  // The nudge row now exists. A later read in the SAME tick must SEE it (the entry was invalidated), not
  // the pre-write `null`. Observed through the decision: with the row visible the lane reads `nudged` and
  // answers `none`; a STALE memo (null) would nudge a SECOND time — the bug the invalidation prevents.
  assert.equal(await steps.silenceStep(lane, { stage: 'working' }, [], at), 'none',
    'the nudge it just wrote is visible — a stale memo would nudge again');
  assert.deepEqual(reads.filter((r) => r.endsWith(':nudge')), [`${ticketId}:nudge`, `${ticketId}:nudge`],
    'the nudge receipt was re-read after the write');
});

// --- The escalation memo is per-tick and per-program ----------------------------------------

test('a watchdog.alert row inserted between ticks is seen by the next tick (memo cleared)', async () => {
  const w = world();
  const clock = fakeClock();
  w.programId = addProgram(w, 'prog-one');
  const session = 'sess-tl-1';
  addLane(w, w.programId, { slug: 'lane-1', ctmSessionId: session });
  const m1 = tmDeliverLaneMessage(w, { sessionId: session, at: T0 });

  const spy = tmSpyOnPrepare(w.db);
  const { watchdog, router } = tmWatchdog(w, clock);
  clock.set(T0 + 31 * MIN);
  const first = await watchdog.tickOnce();
  assert.equal(tmUnactedAlerts(router).length, 1, 'M1 is escalated on tick 1');
  assert.equal(spy.escalationScans.length, 1);

  // BETWEEN ticks: a second message is delivered AND its escalation is already recorded on disk (as a
  // previous process would have left it). The next tick must SEE that row and skip M2.
  const m2 = tmDeliverLaneMessage(w, { sessionId: session, at: T0 });
  tmRecordEscalationRow(w, m2);

  clock.set(T0 + 32 * MIN);
  await watchdog.tickOnce();
  assert.equal(spy.escalationScans.length, 2, 'the scan runs once per tick — the memo did not persist');
  const ids = tmUnactedAlerts(router).map((entry) => entry.alert.unacted_event_id);
  assert.deepEqual(ids, [m1],
    'only M1 was escalated; M2’s pre-existing row was SEEN by the next tick (a stale memo would re-escalate it)');
});

test('one program with several candidate lanes scans the alert rows ONCE', async () => {
  const w = world();
  const clock = fakeClock();
  w.programId = addProgram(w, 'prog-one');
  const sessions = ['sess-a', 'sess-b', 'sess-c'];
  for (const [i, sessionId] of sessions.entries()) addLane(w, w.programId, { slug: `lane-${i}`, ctmSessionId: sessionId });
  for (const sessionId of sessions) tmDeliverLaneMessage(w, { sessionId, at: T0 });

  const spy = tmSpyOnPrepare(w.db);
  clock.set(T0 + 31 * MIN);
  const { watchdog } = tmWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(spy.escalationScans.length, 1, '3 candidate lanes, ONE program-scoped scan');
});

// --- probes: unlisted shapes ----------------------------------------------------------------------

test('probe: a throwing lastLaneSilenceAtMs is "no receipt" and never throws the tick', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-lane-1' });
  const steps = createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    sendAlert: async () => true,
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: () => { throw new Error('program_events gone'); },
    inFlightLandingJob: () => null,
    readLandingJob: null,
    enqueueProgramEvent: async () => 1,
    log: { info: () => {}, error: () => {} },
  });
  const lane = { ticketId, slug: 'lane-one', programId, ctmSessionId: 'sess-lane-1', machineId: '' };
  steps.beginTick();
  await assert.doesNotReject(steps.silenceStep(lane, { stage: 'working' }, [], T0 + 5 * MIN));
});

test('probe: no db handle is "no receipt" and is NOT memoized as a value', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-lane-1' });
  let reads = 0;
  // No `db` dep at all → silenceReceiptAt returns null before any reader runs.
  const steps = createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    sendAlert: async () => true,
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: () => { reads += 1; return null; },
    inFlightLandingJob: () => null,
    readLandingJob: null,
    enqueueProgramEvent: async () => 1,
    log: { info: () => {}, error: () => {} },
  });
  const lane = { ticketId, slug: 'lane-one', programId, ctmSessionId: 'sess-lane-1', machineId: '' };
  steps.beginTick();
  await steps.silenceStep(lane, { stage: 'working' }, [], T0 + 5 * MIN);
  assert.equal(reads, 0, 'no handle → the reader is never called');
});

test('probe: nudge and escalate are SEPARATE memo keys for the same ticket', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-lane-1' });
  const reads = [];
  const steps = createLaneCloseSteps({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    sendAlert: async () => true,
    agentActivityMsFor: () => T0,
    liveWorkerIdsFor: () => [],
    ledgerRunningFor: () => false,
    lastLaneSilenceAtMs: (db, t, which) => { reads.push(which); return null; },
    inFlightLandingJob: () => null,
    readLandingJob: null,
    enqueueProgramEvent: async () => 1,
    log: { info: () => {}, error: () => {} },
  });
  const lane = { ticketId, slug: 'lane-one', programId, ctmSessionId: 'sess-lane-1', machineId: '' };
  steps.beginTick();
  await steps.silenceStep(lane, { stage: 'working' }, [], T0 + 5 * MIN);
  assert.deepEqual(reads.sort(), ['escalate', 'nudge'], 'each kind is its own key');
});

test('probe: an unreadable escalation scan reads as "nothing escalated" — and still scans ONCE per program', async () => {
  // Failure-path probe for the memoized read: `escalatedMessageEventIds` already swallows a broken handle
  // (its own try/catch returns the empty Set), so the memo only changes HOW OFTEN that read runs — once
  // per program per tick. With the scan broken, nothing is known escalated and both lanes alert, exactly
  // as the un-memoized read would have decided.
  const w = world();
  const clock = fakeClock();
  w.programId = addProgram(w, 'prog-one');
  const sessions = ['sess-a', 'sess-b'];
  for (const [i, sessionId] of sessions.entries()) addLane(w, w.programId, { slug: `lane-${i}`, ctmSessionId: sessionId });
  for (const sessionId of sessions) tmDeliverLaneMessage(w, { sessionId, at: T0 });

  let scans = 0;
  const original = w.db.prepare.bind(w.db);
  w.db.prepare = (sql) => {
    // The ESCALATION scan only — `lastLaneSilenceAtMs`'s receipt SQL also ends in `kind = 'watchdog.alert'`
    // (lib/program/watchdog-wiring.js:421), so match the full statement prefix as `tmSpyOnPrepare` does.
    if (String(sql).includes("SELECT payload_json FROM program_events WHERE program_id = ? AND kind = 'watchdog.alert'")) {
      scans += 1;
      throw new Error('program_events gone');
    }
    return original(sql);
  };

  clock.set(T0 + 31 * MIN);
  const { watchdog, router } = tmWatchdog(w, clock);
  await assert.doesNotReject(watchdog.tickOnce(), 'a broken scan never aborts the tick');
  assert.equal(scans, 1, 'the failing scan ran ONCE for the program, not once per lane');
  assert.equal(tmUnactedAlerts(router).length, 2, 'nothing is known escalated, so both lanes escalate');
});

test('probe: unactedLaneMessageStep without a memo still reads the rows itself', async () => {
  // The step is also reachable directly (module scope); its `escalatedFor` is optional and must fall back
  // to the un-memoized read. Driven through the watchdog, whose alert row is the durable receipt.
  const w = world();
  const clock = fakeClock();
  w.programId = addProgram(w, 'prog-one');
  addLane(w, w.programId, { slug: 'lane-1', ctmSessionId: 'sess-tl-1' });
  tmDeliverLaneMessage(w, { sessionId: 'sess-tl-1', at: T0 });
  clock.set(T0 + 31 * MIN);
  const { watchdog, router } = tmWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(tmUnactedAlerts(router).length, 1, 'the step alerts through the normal tick path');
});
