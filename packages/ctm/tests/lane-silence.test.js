'use strict';

// @test-inputs: ../lib/program/lane-silence.js ../lib/env-flags.js ../lib/program/watchdog.js ../lib/program/watchdog-wiring.js ../lib/program/watchdog-lane-steps.js ../lib/program/events.js ../lib/program/stage.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/program/events/

// The flag reader and
// the verdict predicate lib/program/lane-silence.js ships. The change adds `decideLaneSilence` to the same
// module; this file is the first half — the parse of CTM_LANE_SILENCE and its predicate — and both
// are asserted against the REAL ledgers' reason string (`waiting:interrupted`) rather than a literal
// the test repeats.
//
// Half of this file:
//
//   · the THRESHOLDS are pinned equal to WATCHDOG's own — they are spelled as literals in
//     lane-silence.js only because a static require of watchdog.js would close a require cycle;
//   · `decideLaneSilence`'s decision table, clause by clause, with every phase boundary at ±1 ms;
//   · 100 ticks across 5 watchdog re-creations: exactly ONE nudge and ≤1 escalation per episode,
//     and a new episode after agent progress nudges again;
//   · the incident replayed with invented ids (progress report, a restart-cut turn at
//     +5 min, a dead (non-terminal, session-absent) worker row, watchdog re-creations at +15 and +46 min).
//
// Tier: unit. No port, no child process, no require('../db'). The db-backed tests drive the REAL
// watchdog (createWatchdog#tickOnce) and the REAL event router over an in-memory better-sqlite3 handle
// with the real program store, a fake clock and fake platform readers. process.env is touched in
// before()/after() only (H-rules), and `boolFlag` reads the process env at CALL time, so a flip per
// test is honoured.

const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const Database = require('better-sqlite3');

const {
  laneSilenceEnabled, isInterruptedVerdict, INTERRUPTED_REASON,
  decideLaneSilence, LANE_SILENT_NUDGE_MS, LANE_SILENT_ESCALATE_MS,
  sessionStatusWord, CREDENTIAL_LOST,
} = require('../lib/program/lane-silence');
const { credentialLostFlag } = require('../lib/program/lane-liveness');
const { listFlags } = require('../lib/env-flags');
const { WATCHDOG, createWatchdog } = require('../lib/program/watchdog');
const { createEventRouter } = require('../lib/program/events');
const { createProgramStore } = require('../lib/storage/program-store');
const { recordReport } = require('../lib/program/report');
const { createAgentActivityMsFor, createLiveWorkerIdsFor, lastLaneSilenceAtMs } = require('../lib/program/watchdog-wiring');

const FLAG = 'CTM_LANE_SILENCE';

let saved;

before(() => {
  saved = process.env[FLAG];
  delete process.env[FLAG];
});

after(() => {
  if (saved === undefined) delete process.env[FLAG];
  else process.env[FLAG] = saved;
});

test('unset and the empty string both read ON (the source default)', () => {
  delete process.env[FLAG];
  assert.equal(laneSilenceEnabled(), true, 'unset is the source default, ON');
  process.env[FLAG] = '';
  assert.equal(laneSilenceEnabled(), true, 'empty reads ON');
  process.env[FLAG] = '   ';
  assert.equal(laneSilenceEnabled(), true, 'whitespace only reads ON');
});

test('only a falsy token turns it off', () => {
  for (const token of ['0', 'false', 'FALSE', 'no', 'off', ' off ']) {
    process.env[FLAG] = token;
    assert.equal(laneSilenceEnabled(), false, `${JSON.stringify(token)} is OFF`);
  }
});

test('the truthy tokens stay ON', () => {
  for (const token of ['1', 'true', 'yes', 'on']) {
    process.env[FLAG] = token;
    assert.equal(laneSilenceEnabled(), true, `${JSON.stringify(token)} is ON`);
  }
});

test('the flag is registered with the canonical parser, default true', () => {
  const entry = listFlags().find((row) => row.name === FLAG);
  assert.ok(entry, `${FLAG} is registered through lib/env-flags.js#registerFlag`);
  assert.equal(entry.kind, 'bool');
  assert.equal(entry.default, true, 'the source default is ON');
  assert.match(entry.desc, /lane-silent-stall-notice/, 'the registration keeps its source name');
});

test('INTERRUPTED_REASON is the ledger\'s own reason string', () => {
  // lib/session-status-ledger.js#verdict writes `waiting:${w.kind}` for the non-blocking
  // AGENT_WAITING {kind:'interrupted'} the restore path records.
  assert.equal(INTERRUPTED_REASON, 'waiting:interrupted');
});

test('isInterruptedVerdict matches exactly needs_you + waiting:interrupted', () => {
  assert.equal(isInterruptedVerdict({ status: 'needs_you', reason: 'waiting:interrupted' }), true);

  assert.equal(isInterruptedVerdict({ status: 'needs_you', reason: 'waiting:approval' }), false,
    'a blocking approval wait is a person, not work');
  assert.equal(isInterruptedVerdict({ status: 'needs_you', reason: 'waiting:choice' }), false);
  assert.equal(isInterruptedVerdict({ status: 'needs_you' }), false, 'no reason is not this reason');
  assert.equal(isInterruptedVerdict({ status: 'needs_you', reason: 'waiting:interrupted ' }), false,
    'the match is exact — no trimming, no prefix');
  assert.equal(isInterruptedVerdict({ status: 'idle', reason: 'waiting:interrupted' }), false,
    'the status must be needs_you');
  assert.equal(isInterruptedVerdict({ status: 'running', reason: 'waiting:interrupted' }), false);
  assert.equal(isInterruptedVerdict({ status: 'stalled', reason: 'waiting:interrupted' }), false);
});

test('a missing or empty verdict is not an interrupted one', () => {
  for (const verdict of [null, undefined, {}, '', 0, false, 'waiting:interrupted']) {
    assert.equal(isInterruptedVerdict(verdict), false, `${JSON.stringify(verdict)} is not a verdict`);
  }
});

test('the flag does not change the predicate itself', () => {
  // The flag gates the MAPPING (watchdog-wiring#sessionStatusFor, events-wiring#isLocalIdle); the
  // predicate is a pure fact about the verdict, so it answers identically with the flag off.
  process.env[FLAG] = '0';
  assert.equal(laneSilenceEnabled(), false);
  assert.equal(isInterruptedVerdict({ status: 'needs_you', reason: 'waiting:interrupted' }), true);
  delete process.env[FLAG];
  assert.equal(isInterruptedVerdict({ status: 'needs_you', reason: 'waiting:interrupted' }), true);
});

// ==================================================================================================
// The silence episode.
// ==================================================================================================

const MIN = 60_000;
const T0 = Date.parse('2026-11-16T04:02:15.000Z'); // the incident's progress report
const EM = 'sess-em';
const LANE = 'sess-lane-1';

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

function iso(ms) {
  return new Date(ms).toISOString();
}

/** The in-memory handle, the real program store, and the `worker_sessions` table. */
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

function addLane(w, programId, { slug, ctmSessionId = LANE, machineId = '' } = {}) {
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId,
    machineId: machineId === '' ? undefined : machineId, createdAt: iso(T0),
  }).ticket_id;
  w.mutate('programMemberUpsert', { ctmSessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
  return ticketId;
}

function report(w, { at, state = 'progress', summary = 'working' }) {
  return recordReport(
    { ctmSessionId: LANE, state, summary, waiting_on: null, question: null, landing_job_id: null },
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

/** The REAL event router (so the escalation receipt is the durable row that deduplication uses). */
function makeRouter(w, clock) {
  return createEventRouter({
    store: w.mutate, db: w.db, now: () => clock.t,
    sessionAlive: () => true, isIdle: () => true, env: {}, submit: async () => ({ ok: true }),
  });
}

/** A watchdog over the production silence readers, with fakes only for the platform facts. */
function makeWatchdog(w, clock, over = {}) {
  const getSession = over.getSession || (() => null);
  const watchdog = createWatchdog({
    db: w.db,
    store: (op, args) => w.store.mutate(op, args),
    router: over.router || makeRouter(w, clock),
    now: clock.now,
    lastActivityAt: () => null,
    laneLiveness: () => ({ state: 'live' }),
    sessionStatusFor: over.sessionStatusFor || (() => 'idle'),
    agentActivityMsFor: createAgentActivityMsFor({ getSession, statusLedgerVerdict: null }),
    liveWorkerIdsFor: createLiveWorkerIdsFor({ db: () => w.db, getSession }),
    ledgerRunningFor: over.ledgerRunningFor || (() => false),
    lastLaneSilenceAtMs,
  });
  return { watchdog };
}

const NUDGE_SQL = `SELECT * FROM program_events WHERE kind = 'lane.message'
  AND json_extract(payload_json, '$.source') = 'lane_silence'
  AND json_extract(payload_json, '$.ticket_id') = ?`;
const ALERT_SQL = `SELECT * FROM program_events WHERE kind = 'watchdog.alert'
  AND json_extract(payload_json, '$.type') = 'lane_silent'
  AND json_extract(payload_json, '$.ticket_id') = ?`;

function nudgeRows(db, ticketId) {
  return db.prepare(NUDGE_SQL).all(String(ticketId));
}

function alertRows(db, ticketId) {
  return db.prepare(ALERT_SQL).all(String(ticketId));
}

// The two thresholds, pinned against WATCHDOG itself -----------------------------------------

test('the two thresholds ARE WATCHDOG.stallIdleMs / WATCHDOG.waitResolvedGraceMs', () => {
  // lane-silence.js spells them as literals (a static require of watchdog.js would close a require
  // cycle — see that file's header), so THIS is the pin that keeps the source of truth single.
  assert.equal(LANE_SILENT_NUDGE_MS, WATCHDOG.stallIdleMs);
  assert.equal(LANE_SILENT_ESCALATE_MS, WATCHDOG.waitResolvedGraceMs);
  assert.equal(LANE_SILENT_NUDGE_MS, 20 * MIN);
  assert.equal(LANE_SILENT_ESCALATE_MS, 10 * MIN);
});

// The pure decision table ------------------------------------------------------

/** The `input` the rule documents, with every clause at its benign value. */
function input(over = {}) {
  return {
    lane: { ticketId: 'tk_1', slug: 'lane-one', programId: 'prg_1', ctmSessionId: LANE, machineId: '' },
    stage: { stage: 'working' },
    latestReport: { state: 'progress', at: iso(T0), question: null },
    at: T0 + 30 * MIN,
    silenceSinceMs: T0,
    inFlight: { waitingOn: null, landingJob: null, liveWorkerIds: [], ledgerRunning: false },
    lastNudgeAtMs: null,
    lastEscalationAtMs: null,
    ...over,
  };
}

test('the nudge threshold is exact — one millisecond below it is no nudge', () => {
  const at = T0 + 30 * MIN;
  assert.deepEqual(decideLaneSilence(input({ at, silenceSinceMs: at - (LANE_SILENT_NUDGE_MS - 1) })),
    { action: 'none', reason: 'quiet', silenceMs: LANE_SILENT_NUDGE_MS - 1 });
  assert.deepEqual(decideLaneSilence(input({ at, silenceSinceMs: at - LANE_SILENT_NUDGE_MS })),
    { action: 'nudge', reason: 'silent', silenceMs: LANE_SILENT_NUDGE_MS });
  assert.deepEqual(decideLaneSilence(input({ at, silenceSinceMs: at - (LANE_SILENT_NUDGE_MS + 1) })),
    { action: 'nudge', reason: 'silent', silenceMs: LANE_SILENT_NUDGE_MS + 1 });
});

test('stage `idle` is nudged exactly like stage `working`', () => {
  assert.equal(decideLaneSilence(input({ stage: { stage: 'idle' } })).action, 'nudge');
  assert.equal(decideLaneSilence(input({ stage: { stage: 'working' } })).action, 'nudge');
  for (const stage of [{ stage: 'waiting' }, { stage: 'person', action: 'answer' }, { stage: 'parked' }, { stage: 'ended' }]) {
    assert.deepEqual(decideLaneSilence(input({ stage })), { action: 'none', reason: 'stage', silenceMs: 30 * MIN });
  }
});

test('the escalation threshold is exact — ±1 ms around it', () => {
  const nudgedAt = T0 + LANE_SILENT_NUDGE_MS;
  const base = { lastNudgeAtMs: nudgedAt, silenceSinceMs: T0 };
  assert.deepEqual(decideLaneSilence(input({ ...base, at: nudgedAt + LANE_SILENT_ESCALATE_MS - 1 })),
    { action: 'none', reason: 'nudged', silenceMs: LANE_SILENT_NUDGE_MS + LANE_SILENT_ESCALATE_MS - 1 });
  assert.deepEqual(decideLaneSilence(input({ ...base, at: nudgedAt + LANE_SILENT_ESCALATE_MS })),
    { action: 'escalate', reason: 'silent', silenceMs: LANE_SILENT_NUDGE_MS + LANE_SILENT_ESCALATE_MS });
  assert.deepEqual(decideLaneSilence(input({ ...base, at: nudgedAt + LANE_SILENT_ESCALATE_MS + 1 })),
    { action: 'escalate', reason: 'silent', silenceMs: LANE_SILENT_NUDGE_MS + LANE_SILENT_ESCALATE_MS + 1 });
});

test('a nudge and an escalation each happen at most once per episode', () => {
  const at = T0 + 30 * MIN;
  // the nudge's own receipt row is later than the episode start → no second nudge, and no escalation
  // before its 10 min grace.
  assert.deepEqual(decideLaneSilence(input({ at, lastNudgeAtMs: T0 + 25 * MIN })),
    { action: 'none', reason: 'nudged', silenceMs: 30 * MIN });
  // ...and once escalated, nothing further for the same episode.
  assert.deepEqual(decideLaneSilence(input({
    at, lastNudgeAtMs: T0 + 25 * MIN, lastEscalationAtMs: T0 + 29 * MIN,
  })), { action: 'none', reason: 'nudged', silenceMs: 30 * MIN });
});

test('agent progress starts a NEW episode — the next quiet spell nudges again', () => {
  const progressedAt = T0 + 40 * MIN;
  const at = T0 + 65 * MIN;
  assert.deepEqual(decideLaneSilence(input({
    at, silenceSinceMs: progressedAt, lastNudgeAtMs: T0 + 25 * MIN, lastEscalationAtMs: T0 + 30 * MIN,
  })), { action: 'nudge', reason: 'silent', silenceMs: 25 * MIN });
});

test('a RELAUNCH starts a fresh episode — the replaced process\'s silence is not this lane\'s', async () => {
  // The incident: a lane was relaunched into a new process and the next alert measured its silence from
  // BEFORE the relaunch (the old process's last report), so the EM was told the lane had been silent for
  // hours when the new process had barely started. The launch stamp (`brief_json.launched_at`) is the
  // floor: the episode starts at the later of the newest report and the launch.
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  await report(w, { at: T0 }); // the process the relaunch replaced
  const relaunchedAt = T0 + 100 * MIN;
  w.mutate('programLaneUpdate', {
    ticketId,
    briefJson: JSON.stringify({
      state: 'delivered', at: iso(relaunchedAt), launched_at: iso(relaunchedAt), epoch: 'resume', session_id: LANE,
    }),
  });

  const clock = fakeClock(relaunchedAt + 5 * MIN);
  const { watchdog } = makeWatchdog(w, clock);
  await watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 0, 'the pre-relaunch silence is not charged to the new process');

  clock.set(relaunchedAt + LANE_SILENT_NUDGE_MS);
  await watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 1, 'the new episode is measured from the launch instant');
});

test('an interrupted stage is nudged on the FIRST tick, whatever the silence is', () => {
  const stage = { stage: 'working', action: 'interrupted' };
  assert.deepEqual(decideLaneSilence(input({ stage, at: T0 + MIN, silenceSinceMs: T0 })),
    { action: 'nudge', reason: 'interrupted', silenceMs: MIN });
  // ...even with no measurable silence at all (a lane that never reported and has no agent evidence).
  assert.deepEqual(decideLaneSilence(input({ stage, silenceSinceMs: null })),
    { action: 'nudge', reason: 'interrupted', silenceMs: null });
  // ...but the nudge row is the dedup: once sent, the interrupted lane is not nudged again.
  assert.deepEqual(decideLaneSilence(input({ stage, at: T0 + 2 * MIN, silenceSinceMs: T0, lastNudgeAtMs: T0 + MIN })),
    { action: 'none', reason: 'nudged', silenceMs: 2 * MIN });
});

test('each inhibitor alone answers none(in_flight:<kind>)', () => {
  const cases = [
    [{ ...input().inFlight, waitingOn: { kind: 'worker', id: 'w-1' } }, 'in_flight:waiting_on'],
    [{ ...input().inFlight, landingJob: 'job-1' }, 'in_flight:landing_job'],
    [{ ...input().inFlight, liveWorkerIds: ['sess-w-1'] }, 'in_flight:worker'],
    [{ ...input().inFlight, ledgerRunning: true }, 'in_flight:running'],
  ];
  for (const [inFlight, reason] of cases) {
    const decision = decideLaneSilence(input({ inFlight }));
    assert.equal(decision.action, 'none', reason);
    assert.equal(decision.reason, reason);
  }
  // An empty worker list / a false ledger flag is NOT an inhibitor (a dead worker does not inhibit).
  assert.equal(decideLaneSilence(input({ inFlight: { ...input().inFlight, liveWorkerIds: [], ledgerRunning: false } })).action, 'nudge');
});

test('a ready / blocked / failed report, or one with a question, is the EM\'s — not silence', () => {
  for (const state of ['ready', 'blocked', 'failed']) {
    assert.deepEqual(decideLaneSilence(input({ latestReport: { state, at: iso(T0), question: null } })),
      { action: 'none', reason: 'person', silenceMs: 30 * MIN }, state);
  }
  assert.deepEqual(decideLaneSilence(input({ latestReport: { state: 'progress', at: iso(T0), question: 'which branch?' } })),
    { action: 'none', reason: 'person', silenceMs: 30 * MIN });
  // ...and no report at all is not "person": a working lane with no report is still measurable silence.
  assert.equal(decideLaneSilence(input({ latestReport: null })).action, 'nudge');
});

test('the lane-level guards: no lane, ended, remote and session-less all answer none', () => {
  const lane = input().lane;
  assert.equal(decideLaneSilence(input({ lane: null })).reason, 'no_lane');
  assert.equal(decideLaneSilence(input({ lane: { ...lane, ended: { at: iso(T0) } } })).reason, 'ended');
  assert.equal(decideLaneSilence(input({ lane: { ...lane, machineId: 'box-1' } })).reason, 'remote');
  assert.equal(decideLaneSilence(input({ lane: { ...lane, ctmSessionId: null } })).reason, 'no_session');
  // A remote lane is out of scope even for an interrupted stage (its own box owns it).
  assert.equal(decideLaneSilence(input({
    lane: { ...lane, machineId: 'box-1' }, stage: { stage: 'working', action: 'interrupted' },
  })).reason, 'remote');
});

test('the decision never throws on garbage input and always answers the documented shape', () => {
  for (const garbage of [undefined, {}, null, 42, { lane: {}, stage: 'nope', at: 'not-a-time' }]) {
    const decision = decideLaneSilence(garbage);
    assert.ok(['none', 'nudge', 'escalate'].includes(decision.action), JSON.stringify(garbage));
    assert.equal(typeof decision.reason, 'string');
    assert.ok(decision.silenceMs === null || typeof decision.silenceMs === 'number');
  }
});

// 100 Ticks, 5 watchdog re-creations, exactly one nudge and ≤1 escalation ------------------

test('100 ticks across 5 watchdog re-creations → exactly 1 nudge and ≤1 escalation per episode', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-t3d');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  await report(w, { at: T0 });
  const clock = fakeClock(T0);
  let current = makeWatchdog(w, clock);
  for (let tick = 0; tick < 100; tick += 1) {
    // 5 re-creations: a fresh watchdog, its in-memory state empty, over the SAME rows.
    if (tick > 0 && tick % 20 === 0) current = makeWatchdog(w, clock);
    await current.watchdog.tickOnce();
    clock.advance(MIN);
  }
  assert.equal(nudgeRows(w.db, ticketId).length, 1, 'exactly one nudge for the episode');
  assert.equal(nudgeRows(w.db, ticketId)[0].state, 'pending', 'a push row is due now');
  assert.ok(alertRows(w.db, ticketId).length <= 1, 'at most one escalation for the episode');
  const payload = JSON.parse(nudgeRows(w.db, ticketId)[0].payload_json);
  assert.equal(payload.source, 'lane_silence');
  assert.equal(payload.reason, 'silent');
  assert.equal(payload.ticket_id, ticketId);

  // A NEW episode after agent progress: one more nudge, and it is the only new row.
  await report(w, { at: clock.t });
  clock.advance(LANE_SILENT_NUDGE_MS);
  await current.watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 2, 'the new episode nudges again');
  assert.equal(alertRows(w.db, ticketId).length, 1, 'and its escalation has not fired yet');
});

// The incident, replayed with invented ids ------------------------------------------------

test('nudge on the first tick after the cut, no push if the lane reports', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-t3i');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  await report(w, { at: T0 });
  // The incident's dead worker: its row stayed NON-TERMINAL for 64 min while its process was gone.
  w.db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, terminal_status, terminal_at) VALUES (?, ?, ?, ?)')
    .run('sess-worker-dead', LANE, null, null);
  const clock = fakeClock(T0);
  const sessions = new Map([[LANE, { status: 'idle' }]]);
  let status = 'running';
  const build = () => makeWatchdog(w, clock, {
    getSession: (id) => sessions.get(String(id)) || null,
    sessionStatusFor: () => status,
  });

  // t0 (before the restart): a running turn with a fresh report — nothing to do.
  let current = build();
  await current.watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 0);

  // The restart cuts the turn at +5 min: the verdict reads 'interrupted' and the lane sits at its prompt.
  status = 'interrupted';
  clock.set(T0 + 5 * MIN);
  await current.watchdog.tickOnce();
  let nudges = nudgeRows(w.db, ticketId);
  assert.equal(nudges.length, 1, 'nudged on the first tick after the cut');
  assert.equal(JSON.parse(nudges[0].payload_json).reason, 'interrupted');
  assert.equal(alertRows(w.db, ticketId).length, 0, 'no EM push — the lane may just resume');

  // The lane reports at +10 min: agent progress. From here the turn is running again, not interrupted.
  clock.set(T0 + 10 * MIN);
  await report(w, { at: clock.t });
  status = 'idle';

  // A watchdog re-created at +15 min (a second restart) sends nothing new for that episode.
  clock.set(T0 + 15 * MIN);
  current = build();
  await current.watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 1, 'the receipt row survives the restart');
  assert.equal(alertRows(w.db, ticketId).length, 0, 'and the EM was never pushed');

  // ...and at +46 min the lane has been silent since +10: that IS a new episode, so one new nudge —
  // still with no EM push.
  clock.set(T0 + 46 * MIN);
  current = build();
  await current.watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 2);
  assert.equal(alertRows(w.db, ticketId).length, 0);
});

// A fresh watchdog over the same rows cannot repeat an episode ---------------------------

test('re-creating the watchdog mid-episode sends nothing new', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-t3e');
  const ticketId = addLane(w, programId, { slug: 'lane-one' });
  await report(w, { at: T0 });
  const clock = fakeClock(T0 + LANE_SILENT_NUDGE_MS);
  await makeWatchdog(w, clock).watchdog.tickOnce();
  assert.equal(nudgeRows(w.db, ticketId).length, 1);

  for (const offset of [MIN, 5 * MIN, 9 * MIN]) {
    const fresh = makeWatchdog(w, clock);
    clock.set(T0 + LANE_SILENT_NUDGE_MS + offset);
    await fresh.watchdog.tickOnce();
    assert.equal(nudgeRows(w.db, ticketId).length, 1, `nothing new at +${offset / MIN} min`);
    assert.equal(alertRows(w.db, ticketId).length, 0, 'and the escalation grace has not passed');
  }
});

// The status word a STRANDED lead reads ----------------------
//
// A lead whose adopted proxy owner was refused at restore (session._leadRouteAdoptFailed,
// lib/session-create/lead-route-adopt-failure.js) keeps a LIVE process that 401s on every model
// request, while its ledger verdict still says `running`. `sessionStatusWord` must publish the ONE
// word `credential_lost` for it — never the ledger's `running`/`idle` — and every caller that hands
// no session (the pre-existing readers) must keep exactly the word it always got.

test('sessionStatusWord: a flagged session reads credential_lost, outranking its ledger verdict', () => {
  assert.equal(CREDENTIAL_LOST, 'credential_lost');
  const flagged = { id: 'lead-1', _leadRouteAdoptFailed: { at: 7, stage: 'proxy', reason: 'admin_rejected' } };
  for (const verdict of [null, undefined, { status: 'running' }, { status: 'idle' }, { status: 'needs_you', reason: 'waiting:interrupted' }]) {
    assert.equal(sessionStatusWord(verdict, flagged), 'credential_lost', `the flag outranks ${JSON.stringify(verdict)}`);
  }
});

test('sessionStatusWord: an unflagged session is unchanged, and the session arg stays optional', () => {
  assert.equal(sessionStatusWord({ status: 'running' }), 'running', 'the pre-existing two-arg-less call is untouched');
  assert.equal(sessionStatusWord({ status: 'idle' }, { ptyProcess: {} }), 'idle');
  assert.equal(sessionStatusWord({ status: 'idle' }, null), 'idle');
  assert.equal(sessionStatusWord(null, { ptyProcess: {} }), null, 'no verdict and no flag is still null');
});

test('credentialLostFlag: bounded to {reason, at}, and null for anything unset', () => {
  assert.deepEqual(credentialLostFlag({ _leadRouteAdoptFailed: { at: 7, stage: 'proxy', reason: 'admin_rejected', cause: 'x' } }),
    { reason: 'admin_rejected', at: 7 }, 'cause/stage never leak into the row');
  assert.deepEqual(credentialLostFlag({ _leadRouteAdoptFailed: { at: 1, stage: 'route' } }), { reason: null, at: 1 },
    'a missing reason is null, not undefined');
  assert.equal(credentialLostFlag({}), null);
  assert.equal(credentialLostFlag(null), null);
  assert.equal(credentialLostFlag(undefined), null);
});
