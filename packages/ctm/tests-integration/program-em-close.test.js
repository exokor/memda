'use strict';

// @test-inputs: ../lib/program/program-close.js ../lib/program/program-ops.js ../lib/program/store-read.js
//   ../lib/program/lane-liveness.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js
//   ../lib/migrations/v66-program-peer.js ../server/parts/39-handle-kill.js ../server/parts/19-mark-server.js
//   ../public/js/session-phase.js

// Closing
// an EM closes its program — the owner open, the refusal, the cascade, and the orphan end.
//
//   `isLaneRunning` is the CLIENT's `running` bucket over the same fixtures, and false for
//          idle / stale / waiting / parked / closing
//   Kill of an EM with 1 running local lane and no flag -> nothing closed, program active,
//          one `error` frame `code:'program_lanes_running'` naming that lane
//   The same with `closeRunningLanes:true` -> lane closes, then the EM; state='ended',
//          ended_json.by='owner'; no program_members rows left
//   Kill of an EM whose 5 lanes are idle/waiting (the "merge" shape) -> all 5 lanes + the EM
//          closed, program ended, all 6 startup tasks retired
//   Program active, EM not live, 2 idle lanes; lane 1 closes -> still active; lane 2
//          closes -> ended by:'owner'
//   An EM process exit / crash (no user close) -> program unchanged
//   `memda_program_end` from the EM behaves exactly as before (its own test file is green;
//          the one assertion here pins the door's contract at the core boundary)
//   A lane whose machine_id names another machine is NOT killed by the server; it is named in
//          ended_json.leftLanes and its membership is released
//
// Tier: integration. The program rows live in a REAL store over the real DDL (`createProgramStore`,
// v64+v66 ensured on the handle), driven through the REAL `handleKillAsync`/`closeSessionByOwner`.
// Sessions, PTYs, the DB owner and the hub socket are fakes: no agent runs, no port is opened, no
// child process is spawned, and no service is touched. The `S` keys and the module exports it patches
// are snapshotted and put back.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const S = require('../server/state');
const phandleKill = require('../server/parts/39-handle-kill');
const apiInstance = require('../server/parts/48-api-instance');
const getHeadless = require('../server/parts/08-get-headless');
const wsOutbound = require('../server/parts/01-ws-outbound');
const heartbeatToken = require('../server/parts/46-heartbeat-token');
const waitState = require('../server/parts/30-wait-state');
const fireResume = require('../server/parts/33-fire-resume');
const SessionPhase = require('../public/js/session-phase.js');
const programClose = require('../lib/program/program-close');
const { createProgramStore } = require('../lib/storage/program-store');
const { getProgram, listLanes, listMembers } = require('../lib/program/store-read');

const T1 = '2026-11-13T00:00:00.000Z';
const EM = 'sess-em';
const WS = { readyState: 1, clientId: 'wp1-test' };

// The close path now appends ONE provenance
// record through lib/session-close-journal.js, whose path comes from the canonical data resolver. This
// file points that resolver at its OWN tmp dir for the whole run, so a test can never write into a
// live data directory (and the records below are the byte shapes that path produces).
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'program-em-close-data-'));
const TEST_JOURNAL_PATH = path.join(TEST_DATA_DIR, 'session-close-journal.jsonl');
const previousDataDir = process.env.CTM_DATA_DIR;

before(() => { process.env.CTM_DATA_DIR = TEST_DATA_DIR; });

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
  if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = previousDataDir;
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

/** Every accepted-close record this file's own journal holds, in write order. */
function closeRecords() {
  if (!fs.existsSync(TEST_JOURNAL_PATH)) return [];
  return fs.readFileSync(TEST_JOURNAL_PATH, 'utf8').trim().split('\n')
    .filter(Boolean).map((line) => JSON.parse(line));
}

/** One real program store over the real DDL — the same ensure production boots (v64 + v66 + v67). */
function realStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store, mutate: (op, args) => store.mutate(op, args) };
}

function fakeSession(id, extra = {}) {
  return { id, type: 'claude', agentRole: 'lead', ptyProcess: {}, clients: [], ...extra };
}

function flushDeferred() {
  // Two turns: `runOutsideRequestZone` -> `setImmediate` -> the async orphan end.
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
}

const S_KEYS = ['sessions', '_ownerRecovery', 'delegateWorker', 'RESUME_LIFECYCLE_V2_ENABLED', 'agentSessionKernel',
  'sessionDiagnostics', '_killSessionProcess', 'sessionForWorkspaceBinding', 'resolveSessionWorkspaceBinding',
  '_instanceIdentityAccess', 'dbModule', '_deps',
  // The worktree-finish gate's caches: the fake sessions have no worktree, so an empty cache makes the
  // gate a no-op (its real path would shell out to the worktree worker).
  '_sessionWorkspaceBindingCache', '_sessionWorktreeStatusCache', '_richWorktreesCache', '_richWorktreesInFlight',
  // The real status reader the payload uses (markServer._standupLiveStatusForSession) reads the ledger
  // through these two — bound at boot by server/init/07.js from lib/session-status-runtime.js. Here
  // they are stubbed to that contract, so a fixture's own `status` field IS its server verdict.
  '_statusLedgerVerdict', '_ledgerLiveStatus'];
const MODULE_PATCHES = [
  [apiInstance, '_sessionOwnerDecision', () => ({ ok: true, sessionId: 'stub', reason: 'untracked' })],
  [waitState, '_resolveHookApproval', () => {}],
  [fireResume, 'clearSessionResumeBlocked', () => {}],
  [heartbeatToken, 'broadcastSessionList', () => {}],
  [getHeadless, '_retireStartupTaskForUserClose', async (id, label) => { world.calls.push(['retire', id, label]); return { retired: true }; }],
  [getHeadless, '_destroySession', async (id) => { world.calls.push(['destroy', id]); }],
  [wsOutbound, '_wsSend', (_ws, frame) => { world.sent.push(typeof frame === 'string' ? JSON.parse(frame) : frame); return true; }],
];

let world = null;

/**
 * One test world: a real program store, fake sessions, fake PTYs and the REAL close path.
 * @param {{lanes?:number, sessions?:object, programState?:string, dropEm?:boolean, noEm?:boolean}} [opts]
 */
function installWorld({ lanes = 0, sessions = {}, dropEm = false, machineIds = [] } = {}) {
  const { db, store, mutate } = realStore();
  const programId = mutate('programCreate', {
    title: 'merge', emCtmSessionId: EM, charterJson: '{"goal_md":"close me"}', createdAt: T1,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: T1 });
  const laneIds = [];
  const laneTickets = [];
  for (let index = 0; index < lanes; index += 1) {
    const sessionId = `sess-lane-${index + 1}`;
    laneTickets.push(mutate('programLaneCreate', {
      programId, slug: `lane-${index + 1}`, title: `Lane ${index + 1}`, laneClass: 'implementation',
      whySession: 'multi_wp', ctmSessionId: sessionId, machineId: machineIds[index] || '', createdAt: T1,
    }).ticket_id);
    mutate('programMemberUpsert', { ctmSessionId: sessionId, programId, role: 'tl', ticketId: null, joinedAt: T1 });
    laneIds.push(sessionId);
  }

  const map = new Map();
  for (const [id, extra] of Object.entries(sessions)) map.set(id, fakeSession(id, extra));
  if (!dropEm && !map.has(EM)) map.set(EM, fakeSession(EM));

  world = {
    db, store, mutate, programId, laneIds, laneTickets, sessions: map,
    calls: [], sent: [],
    saved: new Map(S_KEYS.map((key) => [key, S[key]])),
    savedPatches: MODULE_PATCHES.map(([mod, key]) => [mod, key, mod[key]]),
  };

  S.sessions = map;
  S._ownerRecovery = { rejectRequest: () => null };
  S.delegateWorker = { retireWorkerLater: () => {} };
  S.RESUME_LIFECYCLE_V2_ENABLED = false;
  S.agentSessionKernel = { forgetSession: (id) => world.calls.push(['forget', id]) };
  S.sessionDiagnostics = { clear: () => {} };
  S._killSessionProcess = (session) => world.calls.push(['kill', session.id]);
  S.sessionForWorkspaceBinding = (session) => session;
  S.resolveSessionWorkspaceBinding = () => null;
  S._sessionWorkspaceBindingCache = new Map();
  S._sessionWorktreeStatusCache = new Map();
  S._richWorktreesCache = new Map();
  S._richWorktreesInFlight = new Map();
  S._instanceIdentityAccess = { getCachedInstanceId: () => 'box-self' };
  // The real db module surface the program rules read/write through (programs are domain 'core').
  S.dbModule = {
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getWorkerSession: () => null,
    listLiveWorkerSessions: () => [],
  };
  S._deps = { grants: null };
  // The ledger seam (server/init/07.js): a fake session's `status` is its verdict, and the verdict's
  // `needs_you` is the wire's `waiting_input` — the same fold lib/session-status-runtime.js:616 makes.
  S._statusLedgerVerdict = (session) => ({
    status: String((session && session.status) || 'unknown'), reason: '', since: 0, turn: null, evidenceAges: {},
  });
  S._ledgerLiveStatus = (session, verdict) => ({
    status: verdict && verdict.status === 'needs_you' ? 'waiting_input' : String((verdict && verdict.status) || ''),
    reason: (verdict && verdict.reason) || '',
    verdict: verdict || null,
  });
  for (const [mod, key, value] of MODULE_PATCHES) mod[key] = value;
  return world;
}

function restoreWorld() {
  if (!world) return;
  for (const key of S_KEYS) {
    if (world.saved.get(key) === undefined) delete S[key];
    else S[key] = world.saved.get(key);
  }
  for (const [mod, key, value] of world.savedPatches) mod[key] = value;
  world = null;
}

/** Run `fn` in a fresh world and ALWAYS put the patched globals back. */
async function withWorld(opts, fn) {
  const w = installWorld(opts);
  try {
    return await fn(w);
  } finally {
    restoreWorld();
  }
}

function programRow(db, programId) {
  return db.prepare('SELECT state, ended_at, ended_json FROM programs WHERE id = ?').get(programId);
}

function retired(w) {
  return w.calls.filter(([kind]) => kind === 'retire').map(([, id]) => id);
}

// --- isLaneRunning IS the client's running bucket ---------------------------

test('isLaneRunning matches the client running bucket on the same fixtures, and is false for not-running ones', () => {
  const wireFixtures = ['running', 'waiting_input', 'stalled', 'idle', 'unknown', 'resuming', '', 'exited'];
  for (const wire of wireFixtures) {
    // The client's own ladder — the module the browser runs (public/js/session-phase.js:174,195).
    const clientRunning = SessionPhase.renderFromRow({ status: wire }, Date.now(), {}).cls === 'running';
    const serverRunning = programClose.isLaneRunning(fakeSession('sess-lane-1'), () => wire);
    assert.equal(serverRunning, clientRunning, `server and client agree on ${JSON.stringify(wire)}`);
  }
  assert.equal(programClose.isLaneRunning(fakeSession('sfx'), () => ({ status: 'running' })), true,
    'the server readers object shape (markServer._standupLiveStatusWithReasonForSession) reads the same');

  // The not-running fixtures. A closing session, a parked placeholder and an exited one are all
  // "not running" even when their raw status would say running.
  const notRunning = [
    { _closing: true },
    { _userCloseAccepted: true },
    { _intentionalKill: true },
    { _exited: true },
    { _restoreDeferred: true, _lifecycleState: 'parked' },
    { _restoreDeferred: true },
  ];
  for (const extra of notRunning) {
    assert.equal(programClose.isLaneRunning(fakeSession('sess-lane-1', extra), () => 'running'), false,
      `not running: ${JSON.stringify(extra)}`);
  }
  assert.equal(programClose.isLaneRunning(null, () => 'running'), false);
  // No reader injected: the session's own fields are read instead.
  assert.equal(programClose.isLaneRunning(fakeSession('x', { status: 'running' })), true);
  assert.equal(programClose.isLaneRunning(fakeSession('x', { liveStatus: 'idle', status: 'running' })), false);
});

// --- Refuse while a lane runs ------------------------------------------------------------

test('a kill of an EM with one running local lane closes NOTHING and answers program_lanes_running', async () => {
  await withWorld({
    lanes: 2,
    sessions: {
      [EM]: {},
      'sess-lane-1': { status: 'running' },
      'sess-lane-2': { status: 'idle' },
    },
  }, async (w) => {
    await phandleKill.handleKillAsync(WS, { id: EM });

    assert.deepEqual(w.calls, [], 'nothing was retired, killed, destroyed or forgotten');
    assert.equal(w.sent.length, 1, 'exactly one frame came back');
    const frame = w.sent[0];
    assert.equal(frame.type, 'error');
    assert.equal(frame.id, EM);
    assert.equal(frame.code, 'program_lanes_running');
    assert.match(frame.message, /^merge still has 1 running lane\(s\): lane-1\. Close them first, or wait\.$/);
    assert.deepEqual(frame.lanes, [{ id: 'sess-lane-1', slug: 'lane-1', title: 'Lane 1' }]);
    assert.equal(programRow(w.db, w.programId).state, 'active', 'the program is untouched');
    assert.equal(listMembers(w.db, w.programId).length, 3, 'memberships untouched');
    assert.equal(w.sessions.get(EM)._closing, undefined, 'the EM was not even marked closing');
  });
});

// --- closeRunningLanes:true cascades -----------------------------------------------------

test('the same kill with closeRunningLanes:true closes the lane, then the EM, and ends the program by owner', async () => {
  await withWorld({
    lanes: 2,
    sessions: {
      [EM]: {},
      'sess-lane-1': { status: 'running' },
      'sess-lane-2': { status: 'idle' },
    },
  }, async (w) => {
    await phandleKill.handleKillAsync(WS, { id: EM, closeRunningLanes: true });

    // The order: every lane closes before the EM. The lanes' own order is the store's (all five rows
    // share one created_at in this fixture, so it is ticket-id order) — the guarantee is lanes-then-EM.
    assert.deepEqual([...retired(w)].sort(), [...w.laneIds, EM].sort(), 'all three sessions were closed');
    assert.equal(retired(w).at(-1), EM, 'and the EM was closed last');
    assert.deepEqual([...w.calls.filter(([kind]) => kind === 'kill').map(([, id]) => id)].sort(),
      [...w.laneIds, EM].sort(), 'every close went through the one close path');
    assert.deepEqual(w.sent, [], 'no refusal: the owner asked for the running lane too');

    const row = programRow(w.db, w.programId);
    assert.equal(row.state, 'ended');
    assert.equal(row.ended_at, row.ended_json ? JSON.parse(row.ended_json).at : null);
    const ended = JSON.parse(row.ended_json);
    assert.equal(ended.by, 'owner');
    assert.equal(ended.outcome, 'closed');
    assert.equal(ended.reason, 'owner closed the EM');
    assert.deepEqual(listMembers(w.db, w.programId), [], 'every membership row is released');
    assert.deepEqual(listLanes(w.db, w.programId).map((lane) => lane.ended && lane.ended.by), ['owner', 'owner']);
  });
});

// --- The incident shape — five IDLE lanes ------------------------------------------------

test('the "merge" shape (5 idle/waiting lanes) closes all 5 lanes and the EM, ends the program, retires all 6 tasks', async () => {
  const lanes = 5;
  const sessions = { [EM]: {} };
  for (let index = 0; index < lanes; index += 1) {
    sessions[`sess-lane-${index + 1}`] = index === 3 ? { status: 'waiting_input' } : { status: 'idle' };
  }
  await withWorld({ lanes, sessions }, async (w) => {
    // The incident's own shape: the EM had ALREADY ended all five lanes two days earlier, and their
    // sessions were still alive. `ended_json` is bookkeeping and must not stop the cascade.
    for (const ticketId of w.laneTickets) {
      w.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify({ by: 'em', outcome: 'stopped' }), updatedAt: T1 });
    }

    await phandleKill.handleKillAsync(WS, { id: EM });

    assert.deepEqual([...retired(w)].sort(), [...w.laneIds, EM].sort(), 'all five lanes and the EM retired their startup tasks');
    assert.equal(retired(w).at(-1), EM, 'the EM is last');
    assert.equal(programRow(w.db, w.programId).state, 'ended');
    assert.equal(JSON.parse(programRow(w.db, w.programId).ended_json).by, 'owner');
    assert.deepEqual(listMembers(w.db, w.programId), []);
    for (const laneId of w.laneIds) assert.equal(w.sessions.get(laneId)._userCloseAccepted, true, `${laneId} accepted its close`);
    assert.equal(getProgram(w.db, w.programId).endedRecord.reason, 'owner closed the EM');
  });
});

// --- an EM-less program ends with its last live lane -------------------------------

test('with the EM gone, the first lane close leaves the program active and the second ends it by owner', async () => {
  await withWorld({
    lanes: 2,
    dropEm: true,
    sessions: { 'sess-lane-1': { status: 'idle' }, 'sess-lane-2': { status: 'idle' } },
  }, async (w) => {
    await phandleKill.handleKillAsync(WS, { id: 'sess-lane-1' });
    await flushDeferred();
    assert.equal(programRow(w.db, w.programId).state, 'active', 'lane 2 is still a live member');

    await phandleKill.handleKillAsync(WS, { id: 'sess-lane-2' });
    await flushDeferred();
    const row = programRow(w.db, w.programId);
    assert.equal(row.state, 'ended', 'the last live lane took the program with it');
    const ended = JSON.parse(row.ended_json);
    assert.equal(ended.by, 'owner');
    assert.equal(ended.reason, 'last lane closed; EM gone');
    assert.deepEqual(listMembers(w.db, w.programId), []);
  });
});

test('closing the EM itself is never the orphan path — the cascade owns that end', async () => {
  await withWorld({ lanes: 1, sessions: { [EM]: {}, 'sess-lane-1': { status: 'idle' } } }, async (w) => {
    await phandleKill.handleKillAsync(WS, { id: EM });
    await flushDeferred();
    const ended = JSON.parse(programRow(w.db, w.programId).ended_json);
    assert.equal(ended.reason, 'owner closed the EM', 'did not race the cascade into a different reason');
  });
});

// --- A crash is not a close --------------------------------------------------------------

test('an EM process exit (no user close) leaves the program active and resumable', async () => {
  await withWorld({ lanes: 2, sessions: { [EM]: {}, 'sess-lane-1': { status: 'idle' } } }, async (w) => {
    // The exit/teardown path: the session record disappears with nothing calling the close door.
    w.sessions.delete(EM);
    await flushDeferred();
    const row = programRow(w.db, w.programId);
    assert.equal(row.state, 'active', 'only a user close ends a program');
    assert.equal(row.ended_json, null);
    assert.equal(listMembers(w.db, w.programId).length, 3, 'and nothing was released');
    // The end is reachable only through the close path: no other server part names these doors.
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server', 'parts', '39-handle-kill.js'), 'utf8');
    assert.match(src, /programClose\.endProgramByOwner\(/);
    assert.match(src, /programClose\.endProgramIfOrphaned\(/);
  });
});

// --- The EM's own program_end is unchanged ------------------------------------------------

test('endProgram still ends the EM\'s own program as by:\'em\' through the shared core', async () => {
  await withWorld({ lanes: 0 }, async (w) => {
    const { endProgram } = require('../lib/program/program-ops');
    const result = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, {
      db: w.db, mutate: w.mutate, now: () => new Date(T1),
    });
    assert.equal(result.ok, true);
    assert.equal(result.already_ended, false);
    assert.deepEqual(result.ended, { at: T1, by: 'em', outcome: 'completed', reason: 'done' });
    assert.deepEqual(JSON.parse(programRow(w.db, w.programId).ended_json).by, 'em');
    // A second call is the idempotent answer, with zero new writes.
    const again = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, {
      db: w.db, mutate: w.mutate, now: () => new Date(T1),
    });
    assert.equal(again.already_ended, true);
  });
});

// --- A lane on another machine is not killed here ----------------------------------

test('a lane whose machine_id names another machine is left alone and reported in ended_json.leftLanes', async () => {
  await withWorld({
    lanes: 2,
    machineIds: ['', 'box-other'],
    sessions: {
      [EM]: {},
      'sess-lane-1': { status: 'idle' },
      'sess-lane-2': { status: 'idle' },
    },
  }, async (w) => {
    await phandleKill.handleKillAsync(WS, { id: EM });

    assert.deepEqual(retired(w), ['sess-lane-1', EM], 'the remote lane is NOT killed by this server');
    assert.equal(w.sessions.get('sess-lane-2')._userCloseAccepted, undefined, 'its session is untouched');
    const ended = JSON.parse(programRow(w.db, w.programId).ended_json);
    assert.deepEqual(ended.leftLanes, ['sess-lane-2']);
    assert.deepEqual(listMembers(w.db, w.programId), [], 'its membership is released all the same');
    assert.equal(getProgram(w.db, w.programId).state, 'ended');
  });
});

// --- Does a refusal raised on the BOX reach the hub socket that relayed the kill? --

test('the box\'s refusal for a relayed kill reaches the hub socket that sent it, viewing or not', () => {
  // Added the missing
  // `kill -> error` row to lib/remote-machine-link.js's REPLY_FOR_REQUEST, so the SAME pending-request
  // mechanism that routes every other reply carries the box's refusal home. This measures what the hub
  // now does with the frame our server part sends: `{type:'error', id, code, message}`.
  const link = require('../lib/remote-machine-link');
  const fixtures = require('../tests/helpers/remote-machine-link-fixtures');
  const refusal = {
    type: 'error', id: 'mirror-em', code: 'program_lanes_running',
    message: 'merge still has 1 running lane(s): lane-1. Close them first, or wait.',
    lanes: [{ id: 'sess-lane-1', slug: 'lane-1', title: 'Lane 1' }],
  };
  const mirror = { machineInstanceId: fixtures.BOX, machineName: 'Box A' };

  // (a) the socket that sent the kill is a VIEWER of that mirror session (it had attached earlier, so
  // the relay holds a viewer registration for it and the box's frame is fanned out to that socket).
  fixtures.FakeBoxSocket.reset();
  link._resetForTests();
  const viewed = fixtures.makeDeps();
  viewed.mirrors.set('mirror-em', mirror);
  const a = fixtures.fakeCtx('tab-a');
  fixtures.readyLink(viewed);
  assert.equal(link.interceptRelay(a.ctx, { type: 'attach', id: 'mirror-em' }, viewed.deps), true);
  const viewerSocketA = fixtures.FakeBoxSocket.last(); // the ctx's OWN viewer link
  viewerSocketA.hello();
  assert.equal(link.interceptRelay(a.ctx, { type: 'kill', id: 'mirror-em' }, viewed.deps), true);
  viewerSocketA.frame(refusal);
  assert.deepEqual(a.frames, [refusal], 'the refusal is fanned out to the viewing socket');

  // (b) the LIST row's × — a bare kill from a socket that never viewed the session (the incident's
  // shape). The kill's pending entry now carries `replyType: 'error'`, so `_routeReplyToOrigin`
  // matches the box's refusal and delivers it to the socket that asked; without that row the frame
  // fell through to `_fanout`, which holds no viewer registration for this socket, and vanished.
  fixtures.FakeBoxSocket.reset();
  link._resetForTests();
  const bare = fixtures.makeDeps();
  bare.mirrors.set('mirror-em', mirror);
  const b = fixtures.fakeCtx('tab-b');
  fixtures.readyLink(bare);
  assert.equal(link.interceptRelay(b.ctx, { type: 'kill', id: 'mirror-em' }, bare.deps), true,
    'the kill still crosses to the box — this is the case that must stay legible');
  const viewerSocketB = fixtures.FakeBoxSocket.last();
  viewerSocketB.hello();
  assert.deepEqual(viewerSocketB.sent.map((f) => f.type), ['client-info', 'kill'],
    'the kill crosses verbatim; it now leaves the pending reply entry that routes the refusal home');
  viewerSocketB.frame(refusal);
  assert.deepEqual(b.frames, [refusal], 'the refusal reaches the hub socket that sent the kill');

  // (c) the box's OTHER kill refusal — the id it no longer holds — travels the
  // same route, so the client's `pendingCloseIds` entry is released either way.
  fixtures.FakeBoxSocket.reset();
  link._resetForTests();
  const gone = fixtures.makeDeps();
  gone.mirrors.set('mirror-em', mirror);
  const c = fixtures.fakeCtx('tab-c');
  fixtures.readyLink(gone);
  assert.equal(link.interceptRelay(c.ctx, { type: 'kill', id: 'mirror-em' }, gone.deps), true);
  const viewerSocketC = fixtures.FakeBoxSocket.last();
  viewerSocketC.hello();
  const notFound = { type: 'error', id: 'mirror-em', code: 'session_not_found', message: 'That session is already closed.' };
  viewerSocketC.frame(notFound);
  assert.deepEqual(c.frames, [notFound], 'session_not_found travels the same route as the lane refusal');
});

// --- The LOCAL fall-through is not a drop, and the two REAL drops still say so -----------------

test('a kill that falls through to the LOCAL handler logs no [kill-drop] line (the other two sites stay)', () => {
  const link = require('../lib/remote-machine-link');
  const fixtures = require('../tests/helpers/remote-machine-link-fixtures');
  // The three [kill-drop] sites write to `console.warn` directly, not to the injected `d.log`.
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const local = fixtures.makeDeps();
    const ctx = fixtures.fakeCtx('tab-local');

    // No mirror for the id: the frame is a LOCAL session's kill, and returning false hands it to the
    // local handler in the same turn. The old line cried "drop" for the one path that never drops.
    link._resetForTests();
    fixtures.FakeBoxSocket.reset();
    assert.equal(link.interceptRelay(ctx.ctx, { type: 'kill', id: 'local-session' }, local.deps), false,
      'a mirror-less kill falls through to the local handler');
    assert.deepEqual(warnings, [], 'no [kill-drop] line for the fall-through path');
    assert.equal(fixtures.FakeBoxSocket.instances.length, 0, 'and nothing was dialed upstream');

    // (1) the REAL drop on a closed link (forward() itself), (2) the real drop when no link can be
    // dialed for a MIRROR id — both keep their warn.
    assert.equal(link.forward({ closed: true }, { type: 'kill', id: 'mirror-em' }, ctx.ctx, local.deps), false);
    assert.match(warnings.at(-1) || '', /^\[kill-drop\] site=relay-link-closed id=mirror-em$/);

    const unreachable = fixtures.makeDeps();
    unreachable.mirrors.set('mirror-em', { machineInstanceId: 'box-gone', machineName: 'Gone Box' });
    assert.equal(link.interceptRelay(ctx.ctx, { type: 'kill', id: 'mirror-em' }, unreachable.deps), false,
      'a mirror whose machine row is missing cannot be relayed — the local handler answers it');
    assert.match(warnings.at(-1) || '', /^\[kill-drop\] site=relay-no-link id=mirror-em$/);
    assert.equal(warnings.length, 2, `exactly the two real drops warned: ${JSON.stringify(warnings)}`);
  } finally {
    console.warn = originalWarn;
    link._resetForTests();
  }
});

// --- An unknown id is answered, not silently swallowed -----------------------------------

test('a kill of an id this server does not hold answers session_not_found on the asking socket', async () => {
  await withWorld({ lanes: 0, dropEm: true }, async (w) => {
    await phandleKill.handleKillAsync(WS, { id: 'wp3-gone-session' });
    assert.deepEqual(w.sent, [{
      type: 'error', id: 'wp3-gone-session', code: 'session_not_found', message: 'That session is already closed.',
    }], 'the client drops its pendingCloseIds from this frame instead of waiting on a close that cannot come');
    assert.deepEqual(w.calls, [], 'and nothing was closed');
  });
});

// --- Idempotence: a second close of an EM whose program already ended -------------------

test('a second EM close after the program already ended writes nothing more (idempotent end)', async () => {
  await withWorld({ lanes: 1, sessions: { [EM]: {}, 'sess-lane-1': { status: 'idle' } } }, async (w) => {
    await phandleKill.handleKillAsync(WS, { id: EM });
    const first = programRow(w.db, w.programId);
    const before = w.calls.length;
    // The program is ended and the EM's membership is gone, so the second close is an ordinary one.
    await phandleKill.handleKillAsync(WS, { id: EM });
    await flushDeferred();
    assert.deepEqual(programRow(w.db, w.programId), first, 'the ended row is byte-identical');
    assert.ok(w.calls.length > before, 'the second close still closed the session itself');
  });
});

// --- session-close provenance ---
// The accepted-close provenance record: written by the ONE close path before any teardown, carrying a
// static call-site source and a bounded, server-resolved actor — and never able to change what a close
// does. The real helper writes the file under this file's own CTM_DATA_DIR (see the header).

test('the accepted record is on disk before the kill runs and before a blocked retire settles', async () => {
  await withWorld({ lanes: 0, dropEm: true, sessions: { 'sess-wp0-a': {} } }, async (w) => {
    const before = closeRecords().length;
    let releaseRetire = () => {};
    let retireSettled = false;
    const blockedRetire = new Promise((resolve) => {
      releaseRetire = () => { retireSettled = true; resolve({ retired: true }); };
    });
    getHeadless._retireStartupTaskForUserClose = async (id) => { w.calls.push(['retire', id]); return blockedRetire; };
    let recordsWhenKilled = -1;
    S._killSessionProcess = (session) => { recordsWhenKilled = closeRecords().length; w.calls.push(['kill', session.id]); };
    const ws = {
      readyState: 1, clientId: 'tab-wp0', socketGeneration: 3,
      auth: { authenticated: true, isLoopback: true, source: 'device-token', transport: 'ws', deviceId: 'dev-1' },
    };

    const closing = phandleKill.handleKillAsync(ws, { id: 'sess-wp0-a' });
    await Promise.resolve(); // one turn: the close has reached its first await (the retire it awaits)

    const written = closeRecords().slice(before);
    assert.equal(written.length, 1, 'the record exists while the retirement it depends on is still blocked');
    assert.equal(recordsWhenKilled, before + 1, 'the record was on disk BEFORE the PTY kill was signalled');
    assert.equal(retireSettled, false, 'retirement has not settled yet');
    assert.deepEqual(written[0], {
      schema: 1,
      event: 'session-close-accepted',
      id: 'sess-wp0-a',
      at: written[0].at,
      reason: 'kill',
      source: 'handle-kill',
      triggerSource: 'handle-kill',
      actor: {
        kind: 'socket', authenticated: true, isLoopback: true, source: 'device-token', transport: 'ws',
        peerInstanceId: null, deviceId: 'dev-1', clientId: 'tab-wp0', socketGeneration: 3,
      },
    });
    assert.match(written[0].at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      'the server stamps its own ISO instant, not a message field');

    releaseRetire();
    await closing;
    assert.deepEqual(retired(w), ['sess-wp0-a'], 'the close then ran its ordinary teardown');
    // The record is a FILE, not a ring entry: clearing the session's ephemeral diagnostics cannot
    // remove it (the incident's own failure mode was losing the provenance with the runtime).
    S.sessionDiagnostics.clear('sess-wp0-a');
    assert.equal(closeRecords().length, before + 1, 'the record outlives the session diagnostics ring');
  });
});

test('every internal path keeps its own static source label, and the frame cannot spoof it', async () => {
  await withWorld({
    lanes: 2,
    sessions: {
      [EM]: {}, 'sess-lane-1': { status: 'idle' },
      // A placeholder lane (no PTY) is the documented path: `closeLaneRuntime` closes it at once,
      // with the lane's own retire label and this pass's source.
      'sess-lane-2': { status: 'idle', ptyProcess: null },
      'sess-plain': {},
    },
  }, async (w) => {
    const before = closeRecords().length;
    const peerWs = {
      readyState: 1, peerLink: 'viewer', clientId: 'peer-viewer',
      auth: { authenticated: true, isLoopback: false, source: 'pool-uplink', transport: 'reach', peerInstanceId: 'box-b' },
    };
    // (1) the ordinary × — reached through handleKillAsync's default source. The frame carries a
    //     spoofed source/reason and an actor this server never reads.
    await phandleKill.handleKillAsync(peerWs, {
      id: 'sess-plain', source: 'attacker', reason: 'attacker', actor: { kind: 'internal' },
    });
    // (2) the program lane runtime close.
    assert.deepEqual(await phandleKill.closeLaneRuntime('sess-lane-2'), { state: 'closed' });
    // (3) the EM close cascades: the lane first, the EM last, each with its own label.
    await phandleKill.handleKillAsync(WS, { id: EM, closeRunningLanes: true });

    const written = closeRecords().slice(before);
    const sourcesOf = (id) => written.filter((row) => row.id === id).map((row) => row.source);
    const triggersOf = (id) => written.filter((row) => row.id === id).map((row) => row.triggerSource);
    assert.deepEqual(sourcesOf('sess-plain'), ['handle-kill'], 'the wire message did not choose the label');
    assert.deepEqual(sourcesOf('sess-lane-2'), ['program-lane-close']);
    assert.deepEqual(sourcesOf('sess-lane-1'), ['program-close-cascade']);
    assert.deepEqual(sourcesOf(EM), ['program-close-em']);
    // With no cascade in front of them, source and triggerSource agree; the cascade keeps
    // the ORIGINAL caller as triggerSource while relabelling source per session.
    assert.deepEqual(triggersOf('sess-plain'), ['handle-kill'], 'a direct close defaults triggerSource to source');
    assert.deepEqual(triggersOf('sess-lane-2'), ['program-lane-close']);
    assert.deepEqual(triggersOf('sess-lane-1'), ['handle-kill'], 'the cascade preserves the asking caller');
    assert.deepEqual(triggersOf(EM), ['handle-kill']);
    assert.deepEqual(written.map((row) => row.reason), [
      'kill', 'program_lane_end', 'program_close_cascade', 'kill',
    ], 'the existing reason labels are preserved');
    const peer = written.find((row) => row.id === 'sess-plain');
    assert.deepEqual(peer.actor, {
      kind: 'peer', authenticated: true, isLoopback: false, source: 'pool-uplink', transport: 'reach',
      peerInstanceId: 'box-b', deviceId: null, clientId: 'peer-viewer', socketGeneration: null,
    }, 'the actor is read from the server-resolved socket, and an absent generation is unknown');
    const laneRuntime = written.find((row) => row.id === 'sess-lane-2');
    assert.equal(laneRuntime.actor.kind, 'internal', 'the lane runtime close has no socket at all');
    assert.equal(laneRuntime.actor.authenticated, null, 'an internal caller never claims an authentication');
    // The cascade runs on the socket that ASKED for the EM close, so the lanes keep that
    // provenance rather than being relabelled internal; an unauthenticated socket is "unknown", not
    // "internal" and not "a human clicked".
    for (const id of ['sess-lane-1', EM]) {
      const row = written.find((entry) => entry.id === id);
      assert.equal(row.actor.kind, 'socket', `${id} keeps the asking socket's provenance`);
      assert.equal(row.actor.authenticated, null, `${id}: a socket with no auth reads unknown`);
      assert.equal(row.actor.clientId, 'wp1-test', 'the asking socket is the one that is named');
    }
  });
});

test('a program cascade keeps the ORIGINAL caller as triggerSource, not just its own label', async () => {
  // The review finding: with `ws === null` on both a cleanup sweep and a peer group close, the
  // cascade's own `program-close-*` label made the two indistinguishable. triggerSource carries the
  // caller through while each session keeps its immediate label.
  await withWorld({ lanes: 1, sessions: { [EM]: {}, 'sess-lane-1': { status: 'idle' } } }, async () => {
    const before = closeRecords().length;
    await phandleKill.handleKillAsync(null, { id: EM, closeRunningLanes: true }, { source: 'session-cleanup' });
    const written = closeRecords().slice(before);
    assert.deepEqual(written.map((row) => [row.id, row.source, row.triggerSource]), [
      ['sess-lane-1', 'program-close-cascade', 'session-cleanup'],
      [EM, 'program-close-em', 'session-cleanup'],
    ], 'every cascade record keeps its own label AND the one server pass that asked');
  });
});

test('a journal write failure returns false and changes none of the close effects', async () => {
  await withWorld({ lanes: 0, dropEm: true, sessions: { 'sess-wp0-b': {} } }, async (w) => {
    const blockedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'program-em-close-blocked-'));
    const fileAsDir = path.join(blockedRoot, 'not-a-dir');
    fs.writeFileSync(fileAsDir, 'x'); // mkdirSync of a child of a FILE fails: the journaller's own failure path
    const before = closeRecords().length;
    process.env.CTM_DATA_DIR = fileAsDir;
    try {
      await phandleKill.handleKillAsync(WS, { id: 'sess-wp0-b' });
    } finally {
      process.env.CTM_DATA_DIR = TEST_DATA_DIR;
      fs.rmSync(blockedRoot, { recursive: true, force: true });
    }
    assert.equal(closeRecords().length, before, 'nothing was appended into the unreadable location');
    assert.deepEqual(retired(w), ['sess-wp0-b'], 'the retirement still ran');
    assert.ok(w.calls.some(([kind]) => kind === 'kill'), 'the PTY kill still ran');
    assert.equal(w.sessions.get('sess-wp0-b')._userCloseAccepted, true, 'the accepted flags are unchanged');
    assert.deepEqual(w.sent, [], 'and no frame changed');
  });
});

test('an unknown id, a program refusal and an owner refusal write no accepted record', async () => {
  // (a) an id this server does not hold.
  await withWorld({ lanes: 0, dropEm: true }, async () => {
    const before = closeRecords().length;
    await phandleKill.handleKillAsync(WS, { id: 'wp0-gone-session' });
    assert.equal(closeRecords().length, before, 'no accepted record for an unknown session');
  });
  // (b) the refusal: an EM with a running lane and no closeRunningLanes.
  await withWorld({ lanes: 1, sessions: { [EM]: {}, 'sess-lane-1': { status: 'running' } } }, async (w) => {
    const before = closeRecords().length;
    await phandleKill.handleKillAsync(WS, { id: EM });
    assert.equal(w.sent.length, 1, 'the refusal frame still goes back');
    assert.equal(closeRecords().length, before, 'a refusal is not an accepted close');
    assert.deepEqual(w.calls, []);
  });
  // (c) the owner-decision refusal (SESSION_ID_REQUIRED) — nothing is closed and nothing is recorded.
  await withWorld({ lanes: 0, dropEm: true, sessions: { 'sess-wp0-c': {} } }, async (w) => {
    const before = closeRecords().length;
    apiInstance._sessionOwnerDecision = () => ({ ok: false, error: 'SESSION_ID_REQUIRED' });
    await phandleKill.handleKillAsync(WS, { id: 'sess-wp0-c' });
    assert.equal(closeRecords().length, before, 'the owner refusal writes nothing');
    assert.deepEqual(w.calls, [], 'and closes nothing');
    assert.equal(w.sessions.get('sess-wp0-c')._closing, undefined, 'the session was not even marked closing');
  });
});
