'use strict';

// @test-inputs: ../lib/program/lane-pin.js ../lib/ws/lifecycle.js ../server/parts/48-api-instance.js
//   ../public/m/session-row.js ../public/index.html ../lib/migrations/v64-program-store.js

// Lanes are not pinnable; the owner pins the program.
//
//   - a PIN of an ACTIVE program's TL lane is refused — 409 {ok:false, error:'lane_pin_not_supported'}
//     over HTTP and {ok:false, error:'lane_pin_not_supported'} over the ws `pin` frame — while an
//     UNPIN of the same lane, a pin of the EM and a pin of a non-program session all succeed
//   - the client offers no Pin where the server would refuse one: the row context menu of a lane
//     row has no Pin item, and the phone's lane card renders no 📌
//
// Tier: unit. The program tables are the REAL v64 DDL (createProgramStore + ensureOnce) in memory; the
// server doors run over a fake session map with the worker-op/broadcast seams stubbed, so no agent runs,
// no port opens, no child process spawns and no service is touched.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');

const { isProgramLaneSession, isProgramLaneSessionFor } = require('../lib/program/lane-pin');
const { createProgramStore } = require('../lib/storage/program-store');
const apiInstance = require('../server/parts/48-api-instance');
const handleMemda = require('../server/parts/04-handle-memda');
const runCtm = require('../server/parts/06-run-ctm');
const heartbeatToken = require('../server/parts/46-heartbeat-token');
const S = require('../server/state');
const lifecycle = require('../lib/ws/lifecycle');
const { dispatchWs } = require('../lib/ws-router');

const T1 = '2026-11-15T00:00:00.000Z';
const EM = 'sess-em-0001';
const LANE = 'sess-lane-0002';
const PLAIN = 'sess-plain-0003';
const OTHER_PROGRAM_LANE = 'sess-lane-0004';

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** The real program store over the real DDL the migrations create (v64 + its guards), in memory. */
function programStore(programStates = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const active = mutate('programCreate', {
    title: 'example-program', emCtmSessionId: EM, charterJson: '{"goal_md":"close lanes"}', createdAt: T1,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId: active, role: 'em', ticketId: null, joinedAt: T1 });
  mutate('programMemberUpsert', { ctmSessionId: LANE, programId: active, role: 'tl', ticketId: null, joinedAt: T1 });
  const other = mutate('programCreate', {
    title: 'voice', emCtmSessionId: 'sess-em-remote', charterJson: '{}', createdAt: T1,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: OTHER_PROGRAM_LANE, programId: other, role: 'tl', ticketId: null, joinedAt: T1 });
  for (const [programId, state] of Object.entries(programStates)) {
    mutate('programUpdate', { id: programId === 'other' ? other : active, state, updatedAt: T1 });
  }
  return { db, mutate, active, other };
}

// --- the pure helper -----------------------------------------------------------------

test('a TL member of an ACTIVE program is a lane; the EM, a non-member and a dead program are not', () => {
  const { db } = programStore();
  assert.equal(isProgramLaneSession(db, LANE), true, 'the TL of an active program is a lane');
  assert.equal(isProgramLaneSession(db, EM), false, 'the EM is the row the owner pins');
  assert.equal(isProgramLaneSession(db, PLAIN), false, 'a session with no membership is not a lane');
  assert.equal(isProgramLaneSession(db, OTHER_PROGRAM_LANE), true);
  // an absent/empty id never reaches the store as "any row"
  assert.equal(isProgramLaneSession(db, ''), false);
  assert.equal(isProgramLaneSession(db, null), false);
  assert.equal(isProgramLaneSession(db, '   '), false);
});

test('a PAUSED or ENDED program\'s lanes are ordinary sessions again', () => {
  for (const state of ['paused', 'ended']) {
    const { db } = programStore({ active: state });
    assert.equal(isProgramLaneSession(db, LANE), false, `a ${state} program does not own its lanes`);
    assert.equal(isProgramLaneSession(db, EM), false);
  }
});

test('an unreadable handle is never a lane — the helper degrades, never throws', () => {
  assert.equal(isProgramLaneSession(null, LANE), false);
  assert.equal(isProgramLaneSession({}, LANE), false);
  // a handle whose program tables were never created (a real store that never ran a program)
  const bare = new Database(':memory:');
  OPEN_DBS.push(bare);
  assert.equal(isProgramLaneSession(bare, LANE), false);
  // ... and one that throws on prepare
  const throwing = { prepare() { throw new Error('no such table: program_members'); } };
  assert.equal(isProgramLaneSession(throwing, LANE), false);
});

test('isProgramLaneSessionFor resolves the handle from deps (and never throws)', () => {
  const { db } = programStore();
  assert.equal(isProgramLaneSessionFor(LANE, { db }), true);
  assert.equal(isProgramLaneSessionFor(LANE, { dbModule: { dbFor: () => db, getDomainDb: () => db } }), true);
  assert.equal(isProgramLaneSessionFor(LANE, { dbModule: { dbFor: () => { throw new Error('locked'); } } }), false);
  assert.equal(isProgramLaneSessionFor(EM, { db }), false);
});

// --- the HTTP door (server/parts/48-api-instance.js#apiSessionPin) ---------------------------

let openDbs = null;
function installServerWorld() {
  const store = programStore();
  const saved = {
    sessions: S.sessions,
    dbModule: S.dbModule,
    projectionCache: S._sessionOwnershipProjectionCache,
    projectionTtl: S._SESSION_OWNERSHIP_PROJECTION_TTL_MS,
    readJson: handleMemda.readJsonRequestBody,
    sendJson: handleMemda.sendJsonResponse,
    workerOp: runCtm._runCtmDbWorkerOp,
    broadcast: heartbeatToken.broadcastSessionList,
  };
  S.sessions = new Map([EM, LANE, PLAIN, OTHER_PROGRAM_LANE].map((id) => [id, { id, type: 'claude', agentRole: 'lead', clients: [] }]));
  S.dbModule = { dbFor: () => store.db, getDomainDb: () => store.db };
  // The ownership door (`_sessionOwnerDecisionAsync`) is an internal call, so it cannot be stubbed from
  // here: an empty projection cache is what "this CTM has no ownership row for the session" IS —
  // `_sessionOwnerDecision` then answers `{ok:true, reason:'untracked'}` and the pin path runs.
  S._sessionOwnershipProjectionCache = new Map();
  S._SESSION_OWNERSHIP_PROJECTION_TTL_MS = 30_000;
  handleMemda.readJsonRequestBody = async (req) => (req && req._testBody) || {};
  handleMemda.sendJsonResponse = (res, status, payload) => { res.statusCode = status; res.body = payload; };
  runCtm._runCtmDbWorkerOp = async (op, args) => { saved.calls.push([op, args]); return { ok: true }; };
  heartbeatToken.broadcastSessionList = () => {};
  saved.calls = [];
  return saved;
}

function restoreServerWorld(saved) {
  S.sessions = saved.sessions;
  S.dbModule = saved.dbModule;
  S._sessionOwnershipProjectionCache = saved.projectionCache;
  S._SESSION_OWNERSHIP_PROJECTION_TTL_MS = saved.projectionTtl;
  handleMemda.readJsonRequestBody = saved.readJson;
  handleMemda.sendJsonResponse = saved.sendJson;
  runCtm._runCtmDbWorkerOp = saved.workerOp;
  heartbeatToken.broadcastSessionList = saved.broadcast;
  openDbs = null;
}

/** One POST /api/sessions/:id/pin through the REAL apiSessionPin, over the fake world above. */
async function postPin(sessionId, body) {
  const res = {};
  const saved = installServerWorld();
  try {
    await apiInstance.apiSessionPin({ _testBody: body }, res, sessionId);
    return { status: res.statusCode, body: res.body, calls: saved.calls };
  } finally {
    restoreServerWorld(saved);
  }
}

test('a PIN of an active program\'s TL lane is refused 409 lane_pin_not_supported, and nothing is written', async () => {
  const refused = await postPin(LANE, { pinned: true });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { ok: false, error: 'lane_pin_not_supported' });
  assert.deepEqual(refused.calls, [], 'the refusal never reaches the startup-task write');
  // a pin with no explicit body flag IS a pin (body.pinned !== false)
  assert.equal((await postPin(LANE, {})).status, 409);
});

test('an UNPIN of the same lane, a pin of the EM and a pin of a non-program session all succeed', async () => {
  const unpin = await postPin(LANE, { pinned: false });
  assert.equal(unpin.status, 200);
  assert.deepEqual(unpin.body, { ok: true, sessionId: LANE, pinned: false });
  assert.equal(unpin.calls.length, 1, 'the unpin writes the lifecycle flag exactly once');

  const em = await postPin(EM, { pinned: true });
  assert.equal(em.status, 200);
  assert.deepEqual(em.body, { ok: true, sessionId: EM, pinned: true });

  const plain = await postPin(PLAIN, { pinned: true });
  assert.equal(plain.status, 200);
  assert.deepEqual(plain.body, { ok: true, sessionId: PLAIN, pinned: true });

  // a session this CTM does not hold keeps its own answer, whatever its membership says
  const missing = await postPin('sess-not-here-0005', { pinned: true });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { ok: false, error: 'session_not_found' });
});

// --- the ws door (lib/ws/lifecycle.js#handlePin) --------------------------------------------

let registered = false;
function ensureRegistered() {
  if (!registered) { lifecycle.register(); registered = true; }
}

function pinDeps(overrides = {}) {
  return {
    sessionOwnerDecision: () => ({ ok: true }),
    ownerDecisionInvalidRequest: () => false,
    emitOwnerMismatchDiagnostic: () => {},
    persistSessionLifecycle: () => {},
    broadcastSessionList: () => {},
    ...overrides,
  };
}

async function sendPin(sessionId, pinned, deps) {
  lifecycle.configure(deps);
  ensureRegistered();
  const sent = [];
  const sessions = new Map([[sessionId, { id: sessionId, clients: [] }]]);
  const ctx = {
    ws: { readyState: 1, clientId: 'c1' },
    getSession: (id) => sessions.get(String(id)) || null,
    send: (raw) => { sent.push(JSON.parse(raw)); },
  };
  await dispatchWs(ctx, { type: 'pin', id: sessionId, pinned });
  return { sent, session: sessions.get(sessionId) };
}

test('the ws pin of a lane answers ok:false error:lane_pin_not_supported and writes nothing', async () => {
  const { sent, session } = await sendPin(LANE, true, pinDeps({ isProgramLaneSession: (id) => id === LANE }));
  assert.deepEqual(sent, [{ type: 'session-lifecycle-result', action: 'pin', id: LANE, ok: false, error: 'lane_pin_not_supported' }]);
  assert.equal(session._lifecyclePinned, undefined, 'a refused pin never stamps the session');
});

test('the ws UNPIN of a lane, and a pin of the EM or a plain session, answer ok:true pinned', async () => {
  const deps = pinDeps({ isProgramLaneSession: (id) => id === LANE });
  const unpin = await sendPin(LANE, false, deps);
  assert.deepEqual(unpin.sent, [{ type: 'session-lifecycle-result', action: 'pin', id: LANE, ok: true, pinned: false }]);
  assert.equal(unpin.session._lifecyclePinned, false);

  const em = await sendPin(EM, true, deps);
  assert.deepEqual(em.sent, [{ type: 'session-lifecycle-result', action: 'pin', id: EM, ok: true, pinned: true }]);
  assert.equal(em.session._lifecyclePinned, true);
});

test('a reader that throws cannot refuse a pin (the pin keeps its ordinary behaviour)', async () => {
  const { sent, session } = await sendPin(PLAIN, true, pinDeps({
    isProgramLaneSession: () => { throw new Error('store locked'); },
  }));
  assert.deepEqual(sent, [{ type: 'session-lifecycle-result', action: 'pin', id: PLAIN, ok: true, pinned: true }]);
  assert.equal(session._lifecyclePinned, true);
});

// --- the client offers no Pin where the server would refuse one ------------------------------

test('the phone lane card renders no pin button; the EM card, a plain card and a worker keep their own', () => {
  const { createSessionRow } = require('../public/m/session-row');
  const deps = {
    cardBucket: () => 'idle',
    state: { activeSession: null },
    verdictChipForCard: () => '',
    projectLeaf: () => 'proj',
    relativeAgeText: () => '1m',
    pinButton: (card) => `<button data-phone-session-pin="${card.id}">📌</button>`,
    esc: (v) => String(v == null ? '' : v),
    renderHomeSearchMatch: () => '',
    cardModelChip: () => '',
    phoneMachineChip: () => '',
    RAIL_FOR_BUCKET: { idle: 'idle' },
    sessionDiffMark: () => '',
    sessionLandingMark: () => '',
  };
  const sessionRow = createSessionRow(deps);
  const card = (id, program) => Object.assign({ id, title: id, lastActivity: T1 }, program ? { program } : {});
  const lane = { id: 'p1', label: 'oss', role: 'tl', ticketId: 'tk1' };

  assert.doesNotMatch(sessionRow(card('lane-card', lane), {}), /📌/, 'a lane card has no pin');
  // the box-relayed shape carries the same value under `meta`
  assert.doesNotMatch(sessionRow({ id: 'lane-meta', title: 'lane-meta', meta: { program: lane } }, {}), /📌/);
  assert.match(sessionRow(card('em-card', { id: 'p1', label: 'oss', role: 'em' }), {}), /📌/, 'the EM card keeps its pin');
  assert.match(sessionRow(card('plain-card'), {}), /📌/, 'a non-program card keeps its pin');
  assert.doesNotMatch(sessionRow(card('worker-card'), { worker: true }), /📌/, 'a worker card was already pin-free');
});

test('the row context menu of a lane row has no Pin item; the EM row and a plain row keep theirs', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const start = source.indexOf('function _showTabContextMenu(');
  assert.ok(start > -1, 'expected _showTabContextMenu in public/index.html');
  const slice = source.slice(start, source.indexOf('\nfunction ', start + 1));
  assert.ok(slice.length > 500, 'expected the sliced context-menu function to be whole');

  const menus = [];
  const context = {
    escAttr: (v) => String(v == null ? '' : v),
    sessionLifecycleView: () => ({ pinned: false, asleep: false }),
    _nsIsAgentWorktreePath: () => false,
    _clientAgentTypeForSession: () => 'claude',
    _hideTabContextMenu: () => {},
    clampMenuToViewport: () => {}, // the menu goes through this sibling helper; the slice holds only _showTabContextMenu
    state: { sessions: new Map(), tabOrder: [] },
    window: { innerWidth: 1280, innerHeight: 900 },
    setTimeout: () => 0,
    document: {
      createElement: () => { const el = { style: {} }; menus.push(el); return el; },
      body: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  };
  vm.createContext(context);
  const showMenu = vm.runInContext(`${slice}\n; _showTabContextMenu`, context, { filename: 'index.html#_showTabContextMenu' });

  const session = (id, program) => {
    context.state.sessions.set(id, { id, meta: program ? { program } : {}, label: id });
    context.state.tabOrder.push(id);
  };
  session('lane-row', { id: 'p1', label: 'oss', role: 'tl', ticketId: 'tk1' });
  session('em-row', { id: 'p1', label: 'oss', role: 'em' });
  session('plain-row');

  const open = (id) => {
    menus.length = 0;
    showMenu({ preventDefault: () => {}, stopPropagation: () => {}, clientX: 10, clientY: 10 }, id);
    return menus[0] ? String(menus[0].innerHTML) : '';
  };

  const laneMenu = open('lane-row');
  assert.doesNotMatch(laneMenu, />Pin</, 'a lane row offers no Pin');
  assert.doesNotMatch(laneMenu, /'pin'/, 'nothing in a lane row’s menu posts the pin action');
  assert.match(laneMenu, />Park now</, 'the rest of the menu is unchanged');

  const emMenu = open('em-row');
  assert.match(emMenu, />Pin</, 'the EM row — the row the owner pins — keeps its Pin');
  assert.match(emMenu, /'pin', \{ pinned: true \}/);
  const plainMenu = open('plain-row');
  assert.match(plainMenu, />Pin</, 'a non-program row keeps its Pin');
});
