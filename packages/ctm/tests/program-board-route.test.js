'use strict';

// @test-inputs: ../lib/api/programs.js ../lib/auth-rules.js ../lib/program/board.js ../lib/program/report.js ../lib/program/staffing.js ../lib/program/store-read-refusal.js ../lib/api/programs/ ../lib/auth-rules/

// The two HTTP doors of the
// program store.
//
//   GET  /api/programs/:id/board    -> { ok, program, lanes, rulings, staffing, alerts, em_edits_today }
//   POST /api/programs/lanes/report -> { ok, ticket_id, stage }
//
// Flag CTM_SUPER_AGENT (lib/env-flags.js, default ON): OFF means BOTH routes answer 404 and no
// program table is touched. The report door additionally needs the CTM runtime bearer — a session id
// in the body is a claim, not authentication.
//
// Tier: unit. In-memory better-sqlite3 behind a db double; no `require('../db')`, no port.

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const programsApi = require('../lib/api/programs');
const { createProgramStore } = require('../lib/storage/program-store');
// The board reads a
// lane's machine under its CURRENT id, so a lane RECORDED under a retired id shows the successor row's
// reachability. The durable alias graph and the catalog are the fixtures the readers already use.
const catalog = require('../lib/remote-machine-catalog');
const continuity = require('../lib/machine-identity-continuity');
const { buildBoard, machineEvidenceFor, laneMachineOf } = require('../lib/program/board');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    // A real ServerResponse takes a header before the status line; the store refusal sets `Retry-After`
    // through this door, so the recorder keeps what was set and merges it with what writeHead adds.
    setHeader(name, value) { this.headers = { ...(this.headers || {}), [name]: value }; },
    writeHead(status, headers) { this.status = status; this.headers = { ...(this.headers || {}), ...headers }; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  return req;
}

// A db double: the program tables live on the wrapped in-memory handle and every write goes through
// the store's single owner-mutation action, exactly as db.js binds it.
function makeDbModule() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  // Production's migration ladder (v64-program-store) creates the program tables at boot, before any
  // route reads them; a bare :memory: double needs the same ensure so the READ paths (getMember in
  // program_start, the board's program row) meet their tables.
  store.ensureOnce(db);
  return {
    db,
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}

function seedProgram(dbModule) {
  const programId = dbModule.programStoreMutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"ship"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = dbModule.programStoreMutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: 'sess-tl', machineId: 'box-1', harness: 'claude-code', createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  dbModule.programStoreMutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl', programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  dbModule.programStoreMutate('programRulingAdd', {
    id: 'rul_seeded_global_1', scope: 'global', textVerbatim: 'never force-push', saidAt: '2026-11-05T00:00:00.000Z',
  });
  return { programId, ticketId };
}

function configure() {
  const dbModule = makeDbModule();
  programsApi.configure({ dbModule });
  return dbModule;
}

// The runtime bearer is the env token lib/runtime-goal-api.js resolves; set it for one test and put
// the environment back exactly as it was (never at module top level).
function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

function withSuperAgentOff(fn) {
  const previous = process.env.CTM_SUPER_AGENT;
  process.env.CTM_SUPER_AGENT = '0';
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_SUPER_AGENT;
    else process.env.CTM_SUPER_AGENT = previous;
  }
}

// --- registration --------------------------------------------------------------------------------

test('register() registers both doors without a duplicate/malformed route, and exports both arrays', () => {
  programsApi.configure({ dbModule: makeDbModule() });
  // Throws on a duplicate exact (method, path) or a route with zero/two of path|prefix|regex — so a
  // clean call is the registration assertion. The router TABLE itself is read back by
  // tests-integration/api-router-parity.test.js (a `tests/` file must not require lib/api-router —
  // `api-*` is a heavy-require signal and would reclassify this file to the integration tier).
  const returned = programsApi.register();
  assert.deepEqual(returned.map((route) => `${route.method} ${route.path}`),
    ['GET /api/programs/staffing', 'PUT /api/programs/staffing'],
    'the staffing surface stays the register() return value');

  assert.deepEqual(
    programsApi.PROGRAM_ROUTES.map((route) => `${route.method} ${route.path || route.regex.source}`),
    ['GET ^\\/api\\/programs\\/([^/]+)\\/board$', 'POST /api/programs/lanes/report'],
  );
  assert.deepEqual(programsApi.STAFFING_ROUTES.map((route) => `${route.method} ${route.path}`),
    ['GET /api/programs/staffing', 'PUT /api/programs/staffing']);
});

// --- GET /api/programs/:id/board ------------------------------------------------------------------

test('the board reads the program, its lanes with computed stages, and the unrevoked global rulings', async () => {
  const dbModule = configure();
  const { programId, ticketId } = seedProgram(dbModule);
  dbModule.programStoreMutate('programReportAppend', {
    ticketId, ctmSessionId: 'sess-tl', state: 'ready', summary: 'shipped', at: '2026-11-05T01:00:00.000Z',
  });

  const res = responseRecorder();
  await programsApi._handlers().handleGetBoard({}, res, programId);
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);

  assert.equal(body.ok, true);
  assert.equal(body.program.id, programId);
  // The program is named by its LABEL — here `programs.title`, because this
  // database has no ctm_sessions row for the EM session. There is no slug on the payload.
  assert.equal(body.program.label, 'Program One');
  assert.equal(body.program.slug, undefined, 'the program payload carries no slug');
  assert.equal(body.program.charter.goal_md, 'ship');

  assert.equal(body.lanes.length, 1);
  const lane = body.lanes[0];
  assert.equal(lane.ticket_id, ticketId);
  assert.equal(lane.slug, 'lane-one');
  assert.equal(lane.lane_class, 'implementation');
  assert.equal(lane.ctm_session_id, 'sess-tl');
  assert.equal(lane.machine, 'box-1');
  assert.equal(lane.harness, 'claude-code');
  assert.deepEqual(lane.stage, { stage: 'person', action: 'review' });
  assert.deepEqual(lane.last_report, { state: 'ready', summary: 'shipped', at: '2026-11-05T01:00:00.000Z' });

  assert.deepEqual(body.rulings, [{
    id: 'rul_seeded_global_1', scope: 'global', version: 1, text_verbatim: 'never force-push', said_at: '2026-11-05T00:00:00.000Z',
  }]);
  assert.deepEqual(body.alerts, []);
  assert.equal(body.em_edits_today, null);
  assert.ok(body.staffing === null || typeof body.staffing === 'object');
});

test('the board resolves an id and 404s a former slug or an unknown program', async () => {
  const dbModule = configure();
  const { programId } = seedProgram(dbModule);

  const byId = responseRecorder();
  await programsApi._handlers().handleGetBoard({}, byId, programId);
  assert.equal(byId.status, 200);
  assert.equal(JSON.parse(byId.body).program.id, programId);

  // A former program name is not a lookup — the slug fallback is deleted, so it misses.
  const bySlug = responseRecorder();
  await programsApi._handlers().handleGetBoard({}, bySlug, 'prog-one');
  assert.equal(bySlug.status, 404);
  assert.equal(JSON.parse(bySlug.body).code, 'program_unknown');

  const missing = responseRecorder();
  await programsApi._handlers().handleGetBoard({}, missing, 'prg_nope');
  assert.equal(missing.status, 404);
  assert.equal(JSON.parse(missing.body).code, 'program_unknown');
});

// --- the store refusal: a program READ never answers a bare 500 ------------------------------------
//
// The board doors run NO DDL (lib/program/board.js#buildBoard) and so never need the core write lock;
// when the store still cannot be read — the cooperative cross-process core write lock is briefly held
// by a writer, or the program schema has not been created yet — the door answers a TYPED, RETRYABLE
// 503 (lib/program/staffing.js#storeReadRefusal) instead of letting the error become a bare 500. Every
// other failure propagates unchanged, so this is a widening of the ANSWER, never of the catch.

const BUSY = () => Object.assign(new Error('database is locked'), { code: 'SQLITE_WRITE_LOCK_BUSY' });

// The real handle passes through untouched EXCEPT one board read, which refuses with `error` — so (on
// /mine/board) the membership lookup still resolves and only the board read fails, exactly the shape a
// held core write lock takes on the serving thread. The LANDED read is the lane list: it is the first
// board read that propagates its failure (the program-row read above it swallows its own into "no such
// program", lib/program/store-read.js#getProgram), so it is where a store refusal is observable.
function storeRefusingHandle(db, error) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql, ...rest) => {
          if (/FROM program_lanes\b/i.test(String(sql))) throw error;
          return target.prepare(sql, ...rest);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function refusingDbModule(error) {
  const dbModule = makeDbModule();
  const { programId } = seedProgram(dbModule);
  const real = dbModule.dbFor;
  dbModule.dbFor = () => storeRefusingHandle(real('programs'), error);
  return { dbModule, programId };
}

test('a board read that cannot take the store lock answers the typed, retryable 503 — never a bare 500', async () => {
  const { dbModule, programId } = refusingDbModule(BUSY());
  programsApi.configure({ dbModule });

  const res = responseRecorder();
  await programsApi._handlers().handleGetBoard({}, res, programId);
  assert.equal(res.status, 503);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'store_busy', 'the refusal is TYPED, not a bare 500');
  assert.equal(typeof body.retry_after, 'number');
  assert.ok(body.retry_after >= 1, 'and it is RETRYABLE');
  assert.ok(String(body.next_step || '').length > 0, 'the caller is told what to do');
  assert.equal(res.headers['Retry-After'], String(body.retry_after), 'the retryable answer carries Retry-After');
});

test('a program schema that is still migrating is the OTHER typed 503 — not a bare 500', async () => {
  const { dbModule, programId } = refusingDbModule(new Error('no such table: program_lanes'));
  programsApi.configure({ dbModule });

  const res = responseRecorder();
  await programsApi._handlers().handleGetBoard({}, res, programId);
  assert.equal(res.status, 503);
  assert.equal(JSON.parse(res.body).code, 'store_schema_pending');
});

test('GET /api/programs/mine/board maps the same refusal, after its membership lookup', async () => {
  const { dbModule, programId } = refusingDbModule(BUSY());
  dbModule.programStoreMutate('programMemberUpsert', {
    ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  programsApi.configure({ dbModule });

  const req = { method: 'GET', headers: { authorization: 'Bearer the-token', 'x-ctm-session-id': 'sess-em' } };
  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handleGetMyBoard(req, res));
  assert.equal(res.status, 503, 'the caller is a real member: the failure is the store, not the membership');
  assert.equal(JSON.parse(res.body).code, 'store_busy');
});

test('the staffing read-back maps a locked core read to the same typed 503, and keeps its own code otherwise', async () => {
  const dbModule = makeDbModule();
  dbModule.getSetting = () => { throw BUSY(); };
  programsApi.configure({ dbModule });

  const res = responseRecorder();
  await programsApi._handlers().handleGetStaffing({}, res, { search: '' });
  assert.equal(res.status, 503);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'store_busy', 'readStaffing wraps the failure in its `cause`; the store code still wins');
  assert.equal(res.headers['Retry-After'], String(body.retry_after));

  // Unchanged: any other unreadable-store refusal keeps its own typed code — the store refusal must
  // not widen into it.
  const other = makeDbModule();
  other.getSetting = () => { throw Object.assign(new Error('main db read refused'), { code: 'CTM_MAIN_DB_REQUEST_FORBIDDEN' }); };
  programsApi.configure({ dbModule: other });
  const typed = responseRecorder();
  await programsApi._handlers().handleGetStaffing({}, typed, { search: '' });
  assert.equal(typed.status, 503);
  assert.equal(JSON.parse(typed.body).code, 'staffing_unreadable');
});

test('any OTHER board failure propagates unchanged — it is never masked as a store refusal', async () => {
  const { dbModule, programId } = refusingDbModule(new Error('kaboom: the program reader is broken'));
  programsApi.configure({ dbModule });

  const res = responseRecorder();
  await assert.rejects(() => programsApi._handlers().handleGetBoard({}, res, programId), /kaboom: the program reader is broken/);
  assert.equal(res.status, 0, 'nothing was answered — a non-store failure is not turned into a 503');
});

test('a missing NON-program table is a real fault, never the "schema pending" refusal', async () => {
  const { dbModule, programId } = refusingDbModule(new Error('no such table: ctm_sessions'));
  programsApi.configure({ dbModule });

  const res = responseRecorder();
  await assert.rejects(() => programsApi._handlers().handleGetBoard({}, res, programId), /no such table: ctm_sessions/);
  assert.equal(res.status, 0);
});

// --- POST /api/programs -----------------------------------------------------------

test('POST /api/programs tolerates a body slug an older client still sends', async () => {
  const dbModule = configure();

  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostProgramStart(
    jsonReq({ ctm_session_id: 'sess-em', slug: 'prog-one', title: 'Program One' }, { bearer: 'the-token' }), res,
  ));
  assert.equal(res.status, 200, 'a slug is ignored, never refused');
  const body = JSON.parse(res.body);
  assert.ok(body.program_id);
  assert.equal(body.slug, undefined, 'the ignored slug is not echoed');
  const row = dbModule.db.prepare('SELECT slug FROM programs WHERE id = ?').get(body.program_id);
  assert.equal(row.slug, body.program_id, 'the dead column holds the program id');
});

// --- POST /api/programs/lanes/report --------------------------------------------------------------

test('the report door needs the runtime bearer: an unauthenticated caller is 401 and writes nothing', async () => {
  const dbModule = configure();
  const { ticketId } = seedProgram(dbModule);

  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'progress', summary: 'hi' }), res,
  ));
  assert.equal(res.status, 401);
  assert.equal(JSON.parse(res.body).error, 'caller_unauthenticated');
  assert.equal(dbModule.db.prepare('SELECT COUNT(*) AS n FROM program_reports WHERE ticket_id = ?').get(ticketId).n, 0);
});

test('a bearer-authenticated report appends and answers with the lane and its new stage', async () => {
  const dbModule = configure();
  const { ticketId } = seedProgram(dbModule);

  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'waiting', summary: 'blocked on CI', waiting_on: { kind: 'lane', ticket_id: 'lane_other' } },
      { bearer: 'the-token' }), res,
  ));
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.ticket_id, ticketId);
  assert.deepEqual(body.stage, { stage: 'waiting', waiting_on: { kind: 'lane', ticket_id: 'lane_other' } });
  // No event router is configured here — the report stayed on the EM's board, and the
  // answer says so rather than letting the TL believe the EM heard it.
  assert.equal(body.em_notified, false, 'a caller with no event router enqueues nothing');

  const row = dbModule.db.prepare('SELECT * FROM program_reports WHERE ticket_id = ?').get(ticketId);
  assert.equal(row.state, 'waiting');
  assert.equal(row.summary, 'blocked on CI');
});

test('a report that names its caller only in the X-CTM-Session-Id header (the Memda client shape) is recorded', async () => {
  const dbModule = configure();
  const { ticketId } = seedProgram(dbModule);

  const req = jsonReq({ state: 'progress', summary: 'header only' }, { bearer: 'the-token' });
  req.headers['x-ctm-session-id'] = 'sess-tl';
  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(req, res));
  assert.equal(res.status, 200, res.body);
  assert.equal(JSON.parse(res.body).ticket_id, ticketId);
  const row = dbModule.db.prepare('SELECT * FROM program_reports WHERE ticket_id = ?').get(ticketId);
  assert.equal(row.summary, 'header only');
});

test('em_notified is the router\'s own answer — true when it enqueued an event, false when it did not', async () => {
  // The route never builds a router of its own; server/init/14.js wires the production one. This test
  // injects a stub through the SAME deps door (`configure({ eventRouter })`) and reads back the ids
  // the route got, so the two branches are pinned without a live events.js.
  const dbModule = makeDbModule();
  const routed = [];
  let enqueued = [];
  programsApi.configure({
    dbModule,
    eventRouter: { onReport: (args) => { routed.push(args); return enqueued; } },
  });
  const { ticketId } = seedProgram(dbModule);

  enqueued = [{ id: 'evt_1' }];
  const woken = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'waiting', summary: 'blocked on CI', waiting_on: { kind: 'lane', ticket_id: 'lane_other' } },
      { bearer: 'the-token' }), woken,
  ));
  assert.equal(woken.status, 200);
  const wokenBody = JSON.parse(woken.body);
  assert.equal(wokenBody.em_notified, true, 'an enqueued event means the EM was told');
  assert.equal(wokenBody.ticket_id, ticketId);
  assert.equal(routed.length, 1, 'the router sees exactly one report');
  assert.equal(routed[0].ticketId, ticketId, 'and it is handed the lane the report resolved');
  assert.deepEqual(routed[0].before, { stage: 'working' }, 'the stage before the write (a lane with no reports is working)');
  assert.deepEqual(routed[0].after, { stage: 'waiting', waiting_on: { kind: 'lane', ticket_id: 'lane_other' } });

  enqueued = [];
  const quiet = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'progress', summary: 'still going' }, { bearer: 'the-token' }), quiet,
  ));
  assert.equal(quiet.status, 200);
  assert.equal(JSON.parse(quiet.body).em_notified, false, 'a board-only report says so');
  assert.equal(routed.length, 2);
});

test('a typed refusal from the store is the caller\'s 400 with its code; a dead lane is 409', async () => {
  const dbModule = configure();
  const { ticketId } = seedProgram(dbModule);

  const stranger = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'nobody', state: 'progress' }, { bearer: 'the-token' }), stranger,
  ));
  assert.equal(stranger.status, 400);
  assert.equal(JSON.parse(stranger.body).code, 'not_a_program_session');

  const waitingish = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'waiting' }, { bearer: 'the-token' }), waitingish,
  ));
  assert.equal(waitingish.status, 400);
  assert.equal(JSON.parse(waitingish.body).code, 'waiting_on_required');

  const dropped = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'dropped', summary: 'done here' }, { bearer: 'the-token' }), dropped,
  ));
  assert.equal(dropped.status, 200);
  assert.deepEqual(JSON.parse(dropped.body).stage, { stage: 'ended' });

  const after = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'progress' }, { bearer: 'the-token' }), after,
  ));
  assert.equal(after.status, 409);
  assert.equal(JSON.parse(after.body).code, 'lane_ended');
  assert.equal(JSON.parse(dropped.body).ticket_id, ticketId, 'both reports named the same lane');
});

test('a malformed body is a 400, never a crash', async () => {
  configure();
  await withRuntimeToken('the-token', async () => {
    const bad = Readable.from([Buffer.from('{not json')]);
    bad.method = 'POST';
    bad.headers = { authorization: 'Bearer the-token' };
    const res = responseRecorder();
    await programsApi._handlers().handlePostReport(bad, res);
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).code, 'invalid_request');
  });
});

// --- the flag --------------------------------------------------------------------------------------

test('CTM_SUPER_AGENT=0 makes the board 404 and does not even reach the store', async () => {
  const dbModule = configure();
  seedProgram(dbModule);
  await withSuperAgentOff(async () => {
    const res = responseRecorder();
    await programsApi._handlers().handleGetBoard({}, res, 'prog-one');
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(res.body).code, 'not_found');
  });
});

test('CTM_SUPER_AGENT=0 makes the report door 404 before the bearer check', async () => {
  configure();
  const res = responseRecorder();
  await withSuperAgentOff(async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'progress' }), res,
  ));
  assert.equal(res.status, 404, 'flag OFF answers 404, not 401 — so this call passes no bearer at all');
  assert.equal(JSON.parse(res.body).code, 'not_found');
});

test('the flag defaults ON in source', () => {
  const previous = process.env.CTM_SUPER_AGENT;
  delete process.env.CTM_SUPER_AGENT;
  try {
    assert.equal(programsApi._handlers().superAgentEnabled(), true);
  } finally {
    if (previous !== undefined) process.env.CTM_SUPER_AGENT = previous;
  }
});

// --- GET /api/programs/mine/board (program_board default) ---------------------------------

test('GET /api/programs/mine/board resolves the caller\'s own program from its membership row', async () => {
  const dbModule = configure();
  const { programId } = seedProgram(dbModule);
  dbModule.programStoreMutate('programMemberUpsert', {
    ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  const req = { method: 'GET', headers: { authorization: 'Bearer the-token', 'x-ctm-session-id': 'sess-em' } };
  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handleGetMyBoard(req, res));
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.program.id, programId);
});

test('GET /api/programs/mine/board is 404 for a caller with no program membership', async () => {
  const dbModule = configure();
  seedProgram(dbModule); // production creates the program tables at boot (migration v64)
  const req = { method: 'GET', headers: { authorization: 'Bearer the-token', 'x-ctm-session-id': 'nobody' } };
  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handleGetMyBoard(req, res));
  assert.equal(res.status, 404);
  assert.equal(JSON.parse(res.body).code, 'not_a_program_session');
});

// The board doors read AS the caller (lib/program/board.js#buildBoardForEm), and that read refuses a
// non-EM member with a TYPED ProgramError (`not_em`, lib/program/watch.js#requireEmRow). The refusal is
// the caller's own status — a lane TL calling the board is 403 `not_em`, never an uncaught 500.
test('a non-EM program member calling a board door is 403 not_em, never a bare 500', async () => {
  const dbModule = configure();
  const { programId } = seedProgram(dbModule); // EM is `sess-em`; `sess-tl` is a plain `tl` member

  // GET /api/programs/:id/board — the caller rides the X-CTM-Session-Id header, so the read is EM-gated.
  const byId = responseRecorder();
  await programsApi._handlers().handleGetBoard(
    { method: 'GET', headers: { 'x-ctm-session-id': 'sess-tl' } }, byId, programId,
  );
  assert.equal(byId.status, 403, byId.body);
  const byIdBody = JSON.parse(byId.body);
  assert.equal(byIdBody.ok, false);
  assert.equal(byIdBody.code, 'not_em');
  assert.equal(byIdBody.message, 'Only the program EM may do that.');

  // GET /api/programs/mine/board — the caller resolves through its own membership row (role `tl`).
  const mine = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handleGetMyBoard(
    { method: 'GET', headers: { authorization: 'Bearer the-token', 'x-ctm-session-id': 'sess-tl' } }, mine,
  ));
  assert.equal(mine.status, 403, mine.body);
  assert.equal(JSON.parse(mine.body).code, 'not_em');
});

// Both POST doors return the CALLER its own pending program events as `inbox`, so a
// busy lane TL is served on the report it is already filing instead of waiting for idle. The
// router is the SAME deps door the em-reply-wake test above uses (`configure({ eventRouter })`);
// the stub simply adds the `takeInbox` door and records the call order, because the inbox must
// be taken AFTER the stage routing.

test('the report door answers with the inbox its router took, after the stage routing', async () => {
  const dbModule = makeDbModule();
  const calls = [];
  const inbox = { count: 1, text: 'X', event_ids: [7], remaining: 0 };
  programsApi.configure({
    dbModule,
    eventRouter: {
      onReport: (args) => { calls.push({ door: 'onReport', args }); return [{ id: 'evt_1' }]; },
      takeInbox: (args) => { calls.push({ door: 'takeInbox', args }); return inbox; },
    },
  });
  const { ticketId } = seedProgram(dbModule);

  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'waiting', summary: 'blocked on CI', waiting_on: { kind: 'lane', ticket_id: 'lane_other' } },
      { bearer: 'the-token' }), res,
  ));
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.em_notified, true, 'the stage routing still answers em_notified');
  assert.deepEqual(body.inbox, inbox, 'the 200 body carries the router\'s inbox verbatim');

  // The floor is this report's own `at` + 1, so a message delivered with this report is counted
  // as answered by the NEXT one (the em-reply-wake reply edge), never by this report.
  const at = dbModule.db.prepare('SELECT at FROM program_reports WHERE ticket_id = ? ORDER BY at DESC, id DESC LIMIT 1').get(ticketId).at;
  assert.equal(calls.length, 2, 'both router doors ran exactly once');
  assert.equal(calls[0].door, 'onReport', 'the stage routing runs first');
  assert.equal(calls[1].door, 'takeInbox', 'and the inbox is taken after it');
  assert.deepEqual(calls[1].args, { target: 'sess-tl', notBeforeMs: Date.parse(at) + 1 });
});

test('the lane-message door answers the EM with its own inbox, targeted at the caller session', async () => {
  const dbModule = makeDbModule();
  const calls = [];
  const inbox = { count: 2, text: 'two updates', event_ids: [11, 12], remaining: 0 };
  programsApi.configure({
    dbModule,
    eventRouter: {
      enqueue: (args) => { calls.push({ door: 'enqueue', args }); return 11; },
      takeInbox: (args) => { calls.push({ door: 'takeInbox', args }); return inbox; },
    },
  });
  const { programId, ticketId } = seedProgram(dbModule);
  // The caller must be the program's EM (program_lane_message is EM-only).
  dbModule.programStoreMutate('programMemberUpsert', {
    ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });

  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostLaneMessage(
    jsonReq({ ctm_session_id: 'sess-em', text: 'this replay is NOT approved' }, { bearer: 'the-token' }), res, ticketId,
  ));
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.event_id, 11, 'the message still enqueues exactly one event');
  assert.deepEqual(body.inbox, inbox, 'the EM is handed the updates waiting for it');

  const take = calls.find((call) => call.door === 'takeInbox');
  assert.deepEqual(take.args, { target: 'sess-em', notBeforeMs: 0 }, 'the inbox is the CALLER\'s own, with no floor');
});

test('an inbox failure is logged and typed — the report is still recorded and the answer is 200', async () => {
  const dbModule = makeDbModule();
  programsApi.configure({
    dbModule,
    eventRouter: {
      onReport: () => [],
      takeInbox: () => { throw new Error('claims exploded'); },
    },
  });
  const { ticketId } = seedProgram(dbModule);

  const logged = [];
  const realConsoleError = console.error;
  console.error = (...args) => { logged.push(args); };
  try {
    const res = responseRecorder();
    await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
      jsonReq({ ctm_session_id: 'sess-tl', state: 'progress', summary: 'still going' }, { bearer: 'the-token' }), res,
    ));
    assert.equal(res.status, 200, 'a failed inbox never fails the route');
    const body = JSON.parse(res.body);
    assert.deepEqual(body.inbox, { count: 0, error: 'inbox_unavailable' }, 'the caller gets a typed marker, not an empty lie');
    assert.equal(body.ok, true);
    assert.equal(dbModule.db.prepare('SELECT COUNT(*) AS n FROM program_reports WHERE ticket_id = ?').get(ticketId).n, 1,
      'the report is recorded anyway — the rows stay pending for the idle path');
    assert.ok(logged.some((line) => String(line[0]).startsWith('[program-events] takeInbox failed:')),
      'the failure is logged, never silently swallowed');
  } finally {
    console.error = realConsoleError;
  }
});

test('with no event router configured the report still answers, with an empty inbox', async () => {
  const dbModule = configure(); // configure() with no eventRouter — the caller before the inbox doors
  seedProgram(dbModule);

  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: 'sess-tl', state: 'progress', summary: 'no router here' }, { bearer: 'the-token' }), res,
  ));
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.inbox, { count: 0 }, 'nothing is waiting, and the route says so plainly');
  assert.equal(body.em_notified, false);
});

/* ================================================================================================
 * A program lane recorded under a RETIRED machine id shows the machine now at its successor id — the
 * same row's reachability, not "unknown". The stored lane row is never rewritten. Pure injected
 * fixtures: an in-memory program store, the catalog view and the module's own alias-mirror boot load.
 * ============================================================================================== */

const RETIRED_MACHINE = 'machine-alias-old';
const SUCCESSOR_MACHINE = 'machine-alias-new';

/** The catalog view: ONE registered machine (`instanceId`) at `health`, plus its live session rows. */
function aliasCatalog({ instanceId = SUCCESSOR_MACHINE, health = 'reachable', rows = null } = {}) {
  catalog._resetForTests();
  catalog.configure({
    registry: {
      listMachines: () => ({
        machines: [{ instanceId, displayName: 'box-a', url: 'http://127.0.0.1:9/x', enabled: true, health }],
        hubNetworkSuspect: false,
      }),
    },
    localSession: () => false,
    localInstanceId: 'inst-this-machine',
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => Date.now(),
    log: { warn() {}, error() {}, log() {} },
  });
  if (rows) catalog.recordSessionList(instanceId, rows);
}

/** Seed the durable `priorId -> successorId` proof into the module's synchronous mirror. */
async function seedMachineAlias(priorId, successorId) {
  continuity._resetForTests();
  await continuity.refreshAliasMirror({
    db: { hubRoleStoreMutate: async (op) => (op === 'aliasList' ? { aliases: [{ priorId, successorId, provenAt: 1 }] } : {}) },
  });
}

/** One program whose single lane is STORED under `machineId`. */
function seedLaneOn(dbModule, machineId) {
  const programId = dbModule.programStoreMutate('programCreate', {
    slug: 'prog-machine-alias', title: 'Machine Alias Program', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"ship"}',
    createdAt: '2026-12-05T00:00:00.000Z',
  }).id;
  const ticketId = dbModule.programStoreMutate('programLaneCreate', {
    programId, slug: 'lane-machine-alias', title: 'Lane Machine Alias', laneClass: 'implementation', whySession: 'repo_home',
    ctmSessionId: 'sess-tl', machineId, harness: 'claude-code', createdAt: '2026-12-05T00:00:00.000Z',
  }).ticket_id;
  dbModule.programStoreMutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl', programId, role: 'tl', ticketId, joinedAt: '2026-12-05T00:00:00.000Z',
  });
  return { programId, ticketId };
}

/** The pool flag (default ON) pinned explicitly for the duration of one case. */
function withProgramPool(fn) {
  const previous = process.env.CTM_PROGRAM_POOL;
  process.env.CTM_PROGRAM_POOL = '1';
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = previous;
  }
}

test('a lane whose machine_id is a retired id reads the successor row\'s reachability', async () => {
  await withProgramPool(async () => {
    const dbModule = makeDbModule();
    const { programId, ticketId } = seedLaneOn(dbModule, RETIRED_MACHINE);
    await seedMachineAlias(RETIRED_MACHINE, SUCCESSOR_MACHINE);
    try {
      aliasCatalog({ health: 'reachable', rows: [{ id: 'sess-tl', type: 'pty', updatedAt: new Date().toISOString() }] });
      assert.equal(machineEvidenceFor(RETIRED_MACHINE, 'sess-tl').known, true, 'the retired id is known through the alias');
      assert.equal(machineEvidenceFor(RETIRED_MACHINE, 'sess-tl').reachable, true, 'and reads the live box\'s reachability');
      assert.equal(laneMachineOf(dbModule.db, 'sess-tl'), SUCCESSOR_MACHINE, 'laneMachineOf reports the machine\'s current id');

      const lane = buildBoard(dbModule.db, programId, {}).lanes.find((row) => row.ticket_id === ticketId);
      assert.equal(lane.machine, RETIRED_MACHINE, 'the stored lane row is never rewritten');
      assert.equal(lane.stage.badge, undefined, 'no machine_unreachable badge: the successor is answering');
    } finally {
      catalog._resetForTests();
      continuity._resetForTests();
    }
  });
});

test('with the successor unreachable the retired-id lane raises the machine badge', async () => {
  await withProgramPool(async () => {
    const dbModule = makeDbModule();
    const { programId, ticketId } = seedLaneOn(dbModule, RETIRED_MACHINE);
    await seedMachineAlias(RETIRED_MACHINE, SUCCESSOR_MACHINE);
    try {
      aliasCatalog({ health: 'unreachable' });
      assert.equal(machineEvidenceFor(RETIRED_MACHINE, 'sess-tl').reachable, false, 'the successor answers unreachable');
      const lane = buildBoard(dbModule.db, programId, {}).lanes.find((row) => row.ticket_id === ticketId);
      assert.equal(lane.stage.badge, 'machine_unreachable', 'the badge is the successor row\'s, read through the alias');
    } finally {
      catalog._resetForTests();
      continuity._resetForTests();
    }
  });
});

test('with no alias, machineEvidenceFor/laneMachineOf keep today\'s answers byte for byte', async () => {
  await withProgramPool(async () => {
    const dbModule = makeDbModule();
    seedLaneOn(dbModule, RETIRED_MACHINE);
    continuity._resetForTests();
    try {
      aliasCatalog({ health: 'reachable' });
      assert.deepEqual(machineEvidenceFor(RETIRED_MACHINE, 'sess-tl'), { known: false, reachable: false, updatedAtMs: null },
        'no proof -> the id is unknown here, exactly as before');
      assert.equal(laneMachineOf(dbModule.db, 'sess-tl'), RETIRED_MACHINE, 'laneMachineOf returns the stored id unchanged');
    } finally {
      catalog._resetForTests();
      continuity._resetForTests();
    }
  });
});
