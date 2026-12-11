'use strict';
// @test-inputs: ../server/parts/27-state-sync.js ../lib/program/lane-close.js ../lib/agent-bundle/drift.js ../lib/session-lifecycle.js

// The agent-bundle drift relaunch must never revive a lane the SA ENDED — and must not be a second
// closer either.
//
// Evidence: a park journal showed ended program lanes parked with `reason:"agent-bundle-drift"` —
// the drift loop parked them with `relaunch:true` and then called `_startDeferredRestoreSession`, so a
// closed lane came back as a cold-started process. A later fix made the pass park such a lane
// FOR REAL instead, but that is still a second closer running its own 30 s policy
// against the watchdog's follow-through. This pass now SKIPS an ended, non-kept local program lane
// entirely: no park, no relaunch, no restore — it only counts it (`summary.closedLane`) and leaves the
// close, its grace and its retry to the one component that owns them (lib/program/watchdog.js).
//
// The keep window moved too: `keep_session:true` holds for LANE_KEEP_MAX_MS — the hour the
// tool text promises — and after that the lane is an ordinary ended lane again. Inside the hour the pass
// keeps today's relaunch path, because the lane is still the SA's.
//
// The unit under test is the REAL `_runAgentBundleDriftPass` (exported by server/parts/27-state-sync.js)
// driven over the REAL libs (lib/agent-bundle/drift.js, lib/session-lifecycle.js,
// lib/program/lane-close.js) with the collaborators the pass reads stubbed — the same style
// tests/lifecycle-wake-refusal.test.js uses for this part. tests/agent-bundle-drift.test.js is the
// pure-rules file and deliberately drives no pass (see its own note at :323-326); the park/relaunch
// DECISION is pinned here end to end instead. `program_lanes` is a fixture database (node:sqlite
// in-memory) — never the real data dir, never port 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const S = require('../server/state');
const stateSync = require('../server/parts/27-state-sync');
const wsOutbound = require('../server/parts/01-ws-outbound');
const getHeadless = require('../server/parts/08-get-headless');
const recordRuntime = require('../server/parts/14-record-runtime');
const recordLifecycle = require('../server/parts/26-record-lifecycle');
const pactiveSession = require('../server/parts/42-active-session');
const startDeferred = require('../server/parts/54-start-deferred');
const { computeDrift, evaluateDriftRelaunch, treeHex } = require('../lib/agent-bundle/drift');
const { evaluateManualPark, lifecycleConfigFromEnv } = require('../lib/session-lifecycle');
const { LANE_CLOSE_REASON } = require('../lib/program/lane-close');

/** A tree the box "owes" the drifted session (any 64-hex works; the drift is applied=null vs this). */
const TREE_HEX = 'bee0e4896bb1a0e1b41d48d350436422c573944d6f31796ad54c17b902a810a7';
const RELAUNCH_PARK = { manual: true, relaunch: true, reason: 'agent-bundle-drift' };
// The park the earlier fix made for a closed lane. It must never be observed here
// again — the drift pass is not a closer (the watchdog's follow-through owns the close and its retry).
const CLOSE_PARK = { manual: true, reason: LANE_CLOSE_REASON };

// ---------------------------------------------------------------- module patches (restored in after())

const PATCHED = [
  [wsOutbound, 'recordSessionDiagnostic'],
  [recordRuntime, '_remoteTerminalAgentType'],
  [recordLifecycle, '_sessionLifecycleView'],
  [recordLifecycle, '_connectedLifecycleClientCount'],
  [pactiveSession, '_listableSessions'],
  [startDeferred, '_startDeferredRestoreSession'],
  [getHeadless, '_getHeadlessRows'],
];
const ORIGINALS = PATCHED.map(([owner, key]) => [owner, key, owner[key]]);
const OPEN_DBS = [];

test.after(() => {
  for (const [owner, key, value] of ORIGINALS) owner[key] = value;
  for (const db of OPEN_DBS) { try { db.close(); } catch { /* expected: an in-memory fixture db, already closed */ } }
});

// ---------------------------------------------------------------- fixture db

/** A `program_lanes` fixture carrying exactly the columns `isClosedProgramLane` reads. */
function laneDb(rows = []) {
  const db = new DatabaseSync(':memory:');
  OPEN_DBS.push(db);
  db.exec('CREATE TABLE program_lanes (ctm_session_id TEXT, ended_json TEXT, machine_id TEXT)');
  const insert = db.prepare('INSERT INTO program_lanes (ctm_session_id, ended_json, machine_id) VALUES (?, ?, ?)');
  for (const row of rows) insert.run(row.ctm_session_id, row.ended_json, row.machine_id);
  return db;
}

function laneRow(sessionId, ended, machineId = '') {
  return { ctm_session_id: sessionId, ended_json: JSON.stringify(ended), machine_id: machineId };
}

// ---------------------------------------------------------------- the pass harness

let parkCalls = [];
let startCalls = [];
let diagnostics = [];
let reports = [];
let parkImpl = null;

/** A drifted (applied=null vs the resolved tree), live, idle Claude session — the exact shape the pass
 *  reaches the closed-lane check with. */
function liveSession(id) {
  return {
    id,
    cmd: 'claude',
    cwd: '/tmp/proj',
    pid: 4321,
    ptyProcess: { pid: 4321 },
    agentBundleTreeHash: null, // spawned before a tree existed -> drift 'no-bundle'
    createdAt: 1_000,
    lastMeaningfulActivityAt: 1_000,
    lastPtyActivity: 0,
    rssMB: 100,
    liveStatus: 'idle',
    queueDepth: 0,
    resumable: true,
    parkable: true,
    _restoreDeferred: false,
  };
}

/** The raw lifecycle view the pass builds (26-record-lifecycle._sessionLifecycleView) — idle, not the
 *  active tab, no draft: the gate MUST pass, so the only thing that can stop the relaunch is the keep window. */
function lifecycleView(session, options = {}) {
  const now = Number(options.now) || Date.now();
  return {
    id: session.id,
    state: 'live',
    liveStatus: 'idle',
    hasPendingApproval: false,
    hasPendingInput: false,
    queueDepth: 0,
    composerDraft: 'empty',
    lastClientDisconnectAt: 0,
    resumable: true,
    parkable: true,
    pinned: false,
    isActiveTab: false,
    isMru: false,
    hasBackgroundShell: false,
    isRestoring: false,
    recentNonStatusActivityAt: 0,
    lastActivatedAt: 0,
    lastFocusedAt: 0,
    lastMeaningfulActivityAt: Number(session.lastMeaningfulActivityAt || now),
    lastPtyOutputAt: 0,
    cpuPct: 0,
    visibilityGraceUntil: 0,
    createdAt: Number(session.createdAt || now),
    rssMB: 0,
  };
}

/** Install `sessions` + the db module under test, and reset every capture. */
function installHost({ sessions, dbModule, park } = {}) {
  parkCalls = []; startCalls = []; diagnostics = []; reports = [];
  parkImpl = typeof park === 'function' ? park : async (id) => {
    // The real park leaves a restartable placeholder behind; the pass reads `_restoreDeferred` back.
    const session = S.sessions.get(id);
    if (session) session._restoreDeferred = true;
    return { ok: true };
  };
  S.sessions = new Map(sessions.map((session) => [session.id, session]));
  S._driftPending = new Map();
  S._driftAttempts = new Map();
  S._driftReconcilePromise = null;
  S.isWorkerSessionObj = () => false;
  S.treeHex = treeHex;
  S.computeDrift = computeDrift;
  S.DRIFT_MAX_ATTEMPTS = 2;
  S.agentBundleStore = { resolveSpawnBundle: async () => ({ treeHash: `sha256:${TREE_HEX}` }) };
  S.readComposerDraft = async () => ({ state: 'empty', reason: null });
  S.evaluateDriftRelaunch = evaluateDriftRelaunch;
  S.evaluateManualPark = evaluateManualPark;
  // A foreground tab DEFERS in production; pin it off so the gate's own verdict cannot be mistaken for
  // the keep-window one (the view above is not a foreground tab either, so this only removes ambient-env doubt).
  S._lifecycleConfig = { ...lifecycleConfigFromEnv({}), driftDeferForeground: false };
  S.getSession = (id) => S.sessions.get(String(id));
  S.errorSink = { report: (...args) => reports.push(args) };
  S.sessionPark = { parkSession: (id, options) => { parkCalls.push({ id, options }); return parkImpl(id, options); } };
  S.dbModule = dbModule;
  wsOutbound.recordSessionDiagnostic = (id, kind, details) => diagnostics.push({ id, kind, details });
  recordRuntime._remoteTerminalAgentType = () => 'claude';
  recordLifecycle._sessionLifecycleView = lifecycleView;
  recordLifecycle._connectedLifecycleClientCount = () => 1;
  pactiveSession._listableSessions = () => Array.from(S.sessions.values());
  startDeferred._startDeferredRestoreSession = async (session, opts) => {
    startCalls.push({ id: session.id, opts });
    return true;
  };
  getHeadless._getHeadlessRows = () => [];
}

const coreModule = (db) => ({ getDomainDb: () => db, getDb: () => db });

const pass = () => stateSync._runAgentBundleDriftPass({ trigger: 'test' });

const closedLaneDiags = () => diagnostics.filter((row) => row.kind === 'agent-bundle-drift-closed-lane');

/** The earlier behaviour, asserted as the today's-relaunch path. */
function assertRelaunched(summary, id) {
  assert.deepEqual(parkCalls, [{ id, options: RELAUNCH_PARK }], 'today: parked WITH relaunch');
  assert.deepEqual(startCalls.map((call) => call.id), [id], 'today: the deferred restore IS started');
  assert.equal(summary.relaunched, 1, 'today: counted as a relaunch');
  assert.equal(summary.closedLane, 0, 'nothing is counted as a closed lane');
  assert.deepEqual(closedLaneDiags(), [], 'and no closed-lane diagnostic is written');
}

// ---------------------------------------------------------------- skip, never park

test('an ended local lane is SKIPPED — no park, no relaunch, no restore', async () => {
  const db = laneDb([laneRow('sess-lane', { at: 1, by: 'em', outcome: 'done' })]);
  installHost({ sessions: [liveSession('sess-lane')], dbModule: coreModule(db) });

  const summary = await pass();

  assert.deepEqual(parkCalls, [], 'the drift pass is not a closer: the follow-through owns the close');
  assert.deepEqual(startCalls, [], '_startDeferredRestoreSession must NOT be called');
  assert.equal(diagnostics.some((row) => row.kind === 'agent-bundle-relaunch'), false, 'no relaunch diagnostic');
  assert.deepEqual(closedLaneDiags(), [{ id: 'sess-lane', kind: 'agent-bundle-drift-closed-lane', details: { skipped: true } }]);
  assert.equal(summary.closedLane, 1, 'counted once, in its own summary bucket');
  assert.equal(summary.relaunched, 0);
  assert.equal(summary.deferred, 0, 'a closed lane is not "deferred" — nothing is owed to it');
  assert.equal(summary.drifted, 1, 'it was still a drifted session...');
  assert.equal(summary.checked, 1);
});

test('the skipped lane is never parked with the lane-close reason either', async () => {
  const db = laneDb([laneRow('sess-lane', { at: 1, by: 'em', outcome: 'done' })]);
  installHost({ sessions: [liveSession('sess-lane')], dbModule: coreModule(db) });

  await pass();

  // The fix parked it here (`{manual:true, reason:LANE_CLOSE_REASON}`); this pass removed that
  // second closer. Nothing may reach `parkSession` for a closed lane at all.
  assert.equal(parkCalls.some((call) => call.options.reason === CLOSE_PARK.reason), false,
    'no lane-close park from the drift pass');
});

test('the skipped lane drops its deferred state and consumes no attempt budget', async () => {
  const db = laneDb([laneRow('sess-lane', { at: 1, by: 'em', outcome: 'done' })]);
  installHost({ sessions: [liveSession('sess-lane')], dbModule: coreModule(db) });
  S._driftPending.set('sess-lane', ['active-tab']);
  S._driftAttempts.set('sess-lane', { expected: TREE_HEX, count: 1 });

  await pass();

  assert.equal(S._driftPending.has('sess-lane'), false, 'the pending entry is dropped (nothing is owed to a closed lane)');
  // The retry budget belongs to a relaunch ATTEMPT; a skipped lane makes none, so the pre-existing entry is
  // left exactly as it was (never incremented, never consulted).
  assert.deepEqual(S._driftAttempts.get('sess-lane'), { expected: TREE_HEX, count: 1 });
});

test('one pass skips the ended lane and relaunches the ordinary drifted session beside it', async () => {
  const db = laneDb([laneRow('sess-lane', { at: 1, by: 'em', outcome: 'done' })]);
  installHost({ sessions: [liveSession('sess-lane'), liveSession('sess-plain')], dbModule: coreModule(db) });

  const summary = await pass();

  assert.deepEqual(parkCalls, [{ id: 'sess-plain', options: RELAUNCH_PARK }], 'only the non-lane session is relaunched');
  assert.deepEqual(startCalls.map((call) => call.id), ['sess-plain'], 'and only it is restarted');
  assert.equal(summary.closedLane, 1);
  assert.equal(summary.relaunched, 1);
});

// ---------------------------------------------------------------- 

test('a keep_session lane INSIDE its hour keeps today\'s relaunch', async () => {
  const db = laneDb([laneRow('sess-keep', { at: new Date().toISOString(), by: 'em', outcome: 'done', keep_session: true })]);
  installHost({ sessions: [liveSession('sess-keep')], dbModule: coreModule(db) });

  const summary = await pass();

  assertRelaunched(summary, 'sess-keep');
});

test('a keep_session lane PAST its hour is skipped like any other ended lane', async () => {
  const db = laneDb([laneRow('sess-keep', { at: new Date(Date.now() - 61 * 60_000).toISOString(), by: 'em', outcome: 'done', keep_session: true })]);
  installHost({ sessions: [liveSession('sess-keep')], dbModule: coreModule(db) });

  const summary = await pass();

  assert.deepEqual(parkCalls, [], 'the promised hour is up: the lane is ended and the follow-through owns it');
  assert.deepEqual(startCalls, []);
  assert.equal(summary.closedLane, 1);
  assert.equal(summary.relaunched, 0);
});

test('a session that names no lane at all keeps today\'s relaunch', async () => {
  installHost({ sessions: [liveSession('sess-plain')], dbModule: coreModule(laneDb()) });

  const summary = await pass();

  assertRelaunched(summary, 'sess-plain');
});

test('an ended REMOTE lane keeps today\'s relaunch (local only in v1)', async () => {
  const db = laneDb([laneRow('sess-remote', { at: 1, by: 'em', outcome: 'done' }, 'box-a-1')]);
  installHost({ sessions: [liveSession('sess-remote')], dbModule: coreModule(db) });

  const summary = await pass();

  assertRelaunched(summary, 'sess-remote');
});

// ---------------------------------------------------------------- 

test('a THROWING core handle falls back to today\'s relaunch path, and REPORTS', async () => {
  installHost({
    sessions: [liveSession('sess-plain')],
    dbModule: { getDomainDb: () => { throw new Error('db unavailable'); } },
  });

  const summary = await pass();

  assertRelaunched(summary, 'sess-plain');
  assert.equal(reports.length, 1, 'the unreadable handle is reported once');
  assert.equal(reports[0][0], 'agent-bundle-drift-closed-lane');
  assert.equal(reports[0][1].message, 'db unavailable');
  assert.deepEqual(reports[0][2], { sessionId: 'sess-plain', stage: 'handle' });
  assert.equal(S._driftPending.has('sess-plain'), false, 'the relaunch completed, so nothing is pending');
});

test('a missing or accessor-less db module falls back to today\'s relaunch path', async () => {
  for (const dbModule of [null, undefined, {}, { getDomainDb: () => null }]) {
    installHost({ sessions: [liveSession('sess-plain')], dbModule });
    const summary = await pass();
    assertRelaunched(summary, 'sess-plain');
    assert.deepEqual(reports, [], `no report for ${JSON.stringify(dbModule)} — nothing threw`);
  }
});

test('a handle whose prepare() throws is not a closed lane (REPORT, today\'s relaunch)', async () => {
  installHost({
    sessions: [liveSession('sess-plain')],
    dbModule: coreModule({ prepare() { throw new Error('database is locked'); } }),
  });
  const warned = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warned.push(args);
  let summary;
  try {
    summary = await pass();
  } finally {
    console.warn = originalWarn;
  }

  assertRelaunched(summary, 'sess-plain');
  assert.equal(warned.length, 1, 'lib/program/lane-close.js reports the unreadable table');
  assert.match(String(warned[0][0]), /isClosedProgramLane read failed/);
});
