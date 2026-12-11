// @test-inputs: ../../../lib/program/watchdog.js ../../../lib/program/events.js ../../../lib/program/rulings.js ../../../lib/program/report.js ../../../lib/program/store-read.js ../../../lib/program/stage.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/program/owner-questions.js ../../../lib/program/owner-question-reminders.js ../../../lib/program/watchdog-wiring.js ../../../lib/program/events/
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const EM = 'sess-em';
const MIN = 60_000;



function iso(ms) {
  return new Date(ms).toISOString();
}

// --- fixtures -------------------------------------------------------------------------------------

// A program with one lane (optionally already waiting on a landing job) and the membership row
// recordReport resolves through — every row written with the real store, so the watchdog reads
// exactly what production writes.
function world({ programSlug = 'prog-one', laneSessionId = 'sess-tl-1', emSessionId = EM, machineId = null, laneOverrides = {} } = {}) {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: programSlug, title: programSlug, emCtmSessionId: emSessionId, charterJson: '{"goal_md":"go"}',
    createdAt: iso(S.T0),
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: `${programSlug}-lane`, title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: laneSessionId,
    machineId: machineId === null ? undefined : machineId, createdAt: iso(S.T0), ...laneOverrides,
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: laneSessionId, programId, role: 'tl', ticketId, joinedAt: iso(S.T0),
  });
  return { db, store, mutate, programId, ticketId, laneSessionId };
}

function fakeClock(t = S.T0) {
  const clock = { t };
  clock.now = () => new Date(clock.t);
  clock.set = (ms) => { clock.t = ms; return clock.t; };
  clock.advance = (ms) => { clock.t += ms; return clock.t; };
  return clock;
}

// The alert sink: every alert the watchdog sends is recorded, so "exactly one" is directly assertable.
function makeRouter() {
  const alerts = [];
  return {
    alerts,
    onWatchdogAlert: ({ programId, alert }) => { alerts.push({ programId, alert }); return [alerts.length]; },
  };
}

function makeWatchdog(parts = {}) {
  const router = parts.router || makeRouter();
  const watchdog = S.createWatchdog({
    db: parts.db,
    store: (op, args) => parts.store.mutate(op, args),
    router,
    now: parts.clock.now,
    lastActivityAt: parts.lastActivityAt || (() => null),
    readLandingJob: parts.readLandingJob || null,
    mainDivergence: parts.mainDivergence || null,
    hostLoad: parts.hostLoad || null,
    closeDue: parts.closeDue || null, // the batch close rule rides this tick
    runBatchLoop: parts.runBatchLoop || null, // The batch loop rides it too
    env: parts.env, // flags: an injected env object, `undefined` = the process env
    // The stall escalation hook. Absent (`|| null`) is exactly today's tick — the
    // branch at lib/program/watchdog.js:1157 is skipped — so every test above keeps its behaviour.
    onStallEscalate: parts.onStallEscalate || null,
  });
  return { watchdog, router, alerts: router.alerts };
}

function report(w, { state = 'progress', summary = 'working', at, waitingOn, question = null, landingJobId = null }) {
  return S.recordReport(
    { ctmSessionId: w.laneSessionId, state, summary, waiting_on: waitingOn || null, question, landing_job_id: landingJobId },
    { db: w.db, mutate: w.mutate, now: () => new Date(at) },
  );
}

function laneRow(w) {
  return w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(w.ticketId);
}

// One landed job record, shaped like lib/landing/queue.js writes it: `timestamps` keyed by the state
// the job ENTERED, which is where its settled_at comes from.
function landedJob(id, settledAt, state = 'landed') {
  return { id, state, timestamps: { queued: iso(S.T0 - 10 * MIN), started: iso(S.T0 - 5 * MIN), [state]: iso(settledAt) } };
}

// --- the batch LOOP rides the same tick, detached and single-flight -------

/** Let every already-scheduled microtask (and one macrotask) run — how this file observes a DETACHED
 *  promise without ever awaiting the loop itself. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

//
// A lane that named its own landing job is WAITING for stall purposes, not stalled; a wait that
// cannot be checked is not a wait. The exemption is DERIVED from the report the lane already
// sent — no new TL behaviour — and it releases as soon as the job settles.

/** The queue's job record as lib/landing/queue.js writes it, for the states this WP distinguishes. */
function jobRecord(id, state) {
  return { id, state, timestamps: { queued: iso(S.T0 - 10 * MIN), started: iso(S.T0 - 5 * MIN) } };
}

// --- main divergence --------------------------------------------------------------------------------

// A shared handle holding SEVERAL programs at once. Divergence is machine-level, so its RECIPIENT SET
// is only observable with more than one
// program — in particular with a program that has no lane at all, which is the incident's shape.
function multiWorld() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const program = (slug, emId) => mutate('programCreate', {
    slug, title: slug, emCtmSessionId: emId, charterJson: '{}', createdAt: iso(S.T0),
  }).id;
  const lane = (programId, slug, { sessionId = `${slug}-tl`, machineId } = {}) => mutate('programLaneCreate', {
    programId, slug: `${slug}-lane`, title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: sessionId, machineId, createdAt: iso(S.T0),
  }).ticket_id;
  return { db, store, mutate, program, lane };
}

/** A watchdog over a multi-program handle in which EVERY lane looks busy, so the tick's only owner
 * alert is the divergence (a silent lane would add its own stall alerts, which this covers).
 * `readDivergence` is a getter so a test can change the fact between ticks. */
function divergenceWatchdog(w, clock, readDivergence) {
  return makeWatchdog({
    db: w.db, store: w.store, clock, mainDivergence: readDivergence, lastActivityAt: () => clock.t,
  });
}

// --- host load ------------------------------------------------------------------------------------

// A tick with a lane that never goes idle, so ONLY the host-load step can alert (the stall
// step needs 20 min of silence, and 6 h of ticks would otherwise produce stall alerts of its own).
function loadedWatchdog(w, clock, loadRef) {
  return makeWatchdog({
    db: w.db, store: w.store, clock, hostLoad: () => loadRef.load, lastActivityAt: () => clock.t,
  });
}

/**
 * The hysteresis shape: alert at t0 (2.0 per core), then the clear line holds for the full 15 min (the episode
 * is over — a shorter hold leaves it open, which the test above pins), then the load rises again
 * and the run jumps to `alertGapFromFirstMs` after t0 and ticks once more.
 */
async function hysteresisRun({ riseAfterHoldMs, alertGapFromFirstMs }) {
  const w = world();
  const t0 = S.T0 + 61 * MIN;
  const clock = fakeClock(t0);
  await report(w, { at: t0 });
  const loadRef = { load: { load1: 4, cores: 2 } };
  const { watchdog, alerts } = loadedWatchdog(w, clock, loadRef);

  await watchdog.tickOnce(); // the first alert, at t0
  loadRef.load = { load1: 1, cores: 2 }; // at or under the clear line
  for (let minute = 1; minute <= 16; minute += 1) {
    clock.advance(MIN);
    await watchdog.tickOnce(); // 15 continuous minutes: the episode ends at t0+16
  }
  loadRef.load = { load1: 4, cores: 2 }; // the rise: the episode is over, so this is a NEW one
  clock.advance(riseAfterHoldMs);
  await watchdog.tickOnce();
  clock.set(t0 + alertGapFromFirstMs);
  await watchdog.tickOnce();
  return { alerts, programId: w.programId };
}

/**
 * A reminder world: the real owner-question instance over a fresh in-memory handle (its rules
 * included), a counter clock, and the deliveries the tick makes. `ops` records every store op, so
 * "markReminded was called once per reminder" is assertable without reading the module's internals.
 */
function reminderWorld() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const clock = { ms: S.T0 };
  const frames = [];
  const pushes = [];
  const ops = [];
  const questions = S.createOwnerQuestions({
    store: (op, args) => { ops.push(op); return store.mutate(op, args); },
    db: () => db,
    nowMs: () => clock.ms,
  });
  const reminders = S.createOwnerQuestionReminders({
    store: () => questions,
    broadcast: (frame) => frames.push(frame),
    notifyMobile: (input) => pushes.push(input),
    nowMs: () => clock.ms,
  });
  return { db, clock, frames, pushes, ops, questions, reminders };
}

function remindCounts(w) {
  return w.db.prepare('SELECT asker_session_id, remind_count FROM owner_questions ORDER BY asker_session_id').all();
}

/** A program with ONE economy lane on claude-code, ready to be escalated. */
function escalationWorld() {
  return world({
    laneOverrides: { harness: 'claude-code', stallCount: 0, modelChoiceJson: JSON.stringify(S.ECONOMY_CHOICE) },
  });
}

/** The hook's deps: an in-memory store, an injected clock, the owner's staffing row, a spy switch. */
function stallEscalationDeps(w, over = {}) {
  const calls = { switched: [] };
  const deps = {
    db: () => w.db,
    mutate: w.mutate,
    router: null,
    readLandingJob: null,
    readRunnerAlive: null,
    now: () => S.T0,
    staffingDeps: {
      getSetting: (key, defaultValue) => (key === 'staffing_defaults' ? S.TL_STAFFING : defaultValue),
      listModelOptions: async () => [],
    },
    switchLeadModel: async (args) => { calls.switched.push(args); return { ok: true }; },
    ...over,
  };
  return { deps, calls };
}

/** The escalation events the entry point enqueued — the durable delivery evidence. */
function escalationEvents(w) {
  return w.db.prepare(
    "SELECT * FROM program_events WHERE kind = 'lane.stage' AND json_extract(payload_json, '$.reason') = 'economy_escalation' ORDER BY id",
  ).all();
}

/** The first object literal's top-level keys after `marker` — see the transport-only server test. */
function objectLiteralAfter(maskedText, originalText, marker) {
  const at = maskedText.indexOf(marker);
  assert.notEqual(at, -1, `marker ${JSON.stringify(marker)} not found in the sliced source`);
  const openBrace = maskedText.indexOf('{', at + marker.length);
  assert.notEqual(openBrace, -1, `no "{" after ${JSON.stringify(marker)}`);
  let depth = 0;
  let closeBrace = -1;
  for (let i = openBrace; i < maskedText.length; i += 1) {
    if (maskedText[i] === '{') depth += 1;
    else if (maskedText[i] === '}') {
      depth -= 1;
      if (depth === 0) { closeBrace = i; break; }
    }
  }
  assert.notEqual(closeBrace, -1, `unbalanced braces after ${JSON.stringify(marker)}`);
  const maskedSlice = maskedText.slice(openBrace + 1, closeBrace);
  // Top-level comma split, respecting () [] {} nesting inside property VALUES.
  const segments = [];
  let nest = 0;
  let start = 0;
  for (let i = 0; i <= maskedSlice.length; i += 1) {
    const ch = i < maskedSlice.length ? maskedSlice[i] : ',';
    if ('([{'.includes(ch)) nest += 1;
    else if (')]}'.includes(ch)) nest -= 1;
    else if (ch === ',' && nest === 0) { segments.push(maskedSlice.slice(start, i)); start = i + 1; }
  }
  const keys = [];
  for (const raw of segments) {
    const seg = raw.trim();
    if (!seg) continue;
    const colon = seg.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*:/);
    if (colon) { keys.push(colon[1]); continue; }
    const shorthand = seg.match(/^([A-Za-z_$][A-Za-z0-9_$]*)$/);
    if (shorthand) keys.push(shorthand[1]);
  }
  return { keys, slice: originalText.slice(openBrace, closeBrace + 1) };
}

// ---------------------------------------------------------------------------------------------------
// An already-escalated lane is no longer a dead end: the de-dup exists to stop a SECOND escalation,
// and it must not also block the CONVERGENCE the lane needs (retry a failed switch, reconcile the
// running-vs-recorded model) — exactly the lanes that need it most.
// ---------------------------------------------------------------------------------------------------

/** A `source:'escalation'` lane on the TL default (`claude-opus-4-5`), optionally already failed. */
function escalatedLaneOverrides(extra = {}) {
  return {
    laneOverrides: {
      harness: 'claude-code',
      stallCount: S.WATCHDOG.stallAlertAt,
      modelChoiceJson: JSON.stringify({ tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'T3', source: 'escalation', ...extra }),
    },
  };
}
exports.iso = iso;
exports.world = world;
exports.fakeClock = fakeClock;
exports.makeRouter = makeRouter;
exports.makeWatchdog = makeWatchdog;
exports.report = report;
exports.laneRow = laneRow;
exports.landedJob = landedJob;
exports.flush = flush;
exports.jobRecord = jobRecord;
exports.multiWorld = multiWorld;
exports.divergenceWatchdog = divergenceWatchdog;
exports.loadedWatchdog = loadedWatchdog;
exports.hysteresisRun = hysteresisRun;
exports.reminderWorld = reminderWorld;
exports.remindCounts = remindCounts;
exports.escalationWorld = escalationWorld;
exports.stallEscalationDeps = stallEscalationDeps;
exports.escalationEvents = escalationEvents;
exports.objectLiteralAfter = objectLiteralAfter;
exports.escalatedLaneOverrides = escalatedLaneOverrides;
