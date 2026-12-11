'use strict';

// @test-inputs: ../lib/program/lane-liveness.js ../lib/program/stage.js ../lib/program/board.js ../lib/program/program-ops.js ../lib/program/events-render.js ../lib/api/programs.js ../lib/api/programs/parts/01-super-agent.js ../lib/api/programs/parts/02-handle-post.js ../lib/api/programs/parts/03-register.js ../lib/api/programs/parts/04-board-deps.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/db-domain-tables.js

// The EM
// SEES A BLOCKED LANE.
//
// The incident: Claude Code 2.1.326 stopped on its add-dir trust prompt, the resume ladder quarantined
// the lane's session, and the board still called the lane `parked` — so the EM waited on a lane that
// could never answer, and every message it sent came back `ok:true` with no hint that nothing had
// heard it. The three surfaces this file pins:
//
//   1. laneLiveness(session, {resumeBlockOf}) -> { state:'blocked', block_code, block_message, dialog }
//   2. computeLaneStage(lane, …, liveness)    -> { stage:'blocked', block_code, dialog }, never 'parked'
//   3. laneMessage(...)                       -> { event_id, delivery:{state:'lane_blocked'|'lane_absent'|'queued'} }
//
// Tier: unit. In-memory better-sqlite3; no port, no child process, no module-top-level env write.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { laneLiveness } = require('../lib/program/lane-liveness');
const { computeLaneStage } = require('../lib/program/stage');
const { buildBoard } = require('../lib/program/board');
const { laneMessage } = require('../lib/program/program-ops');
const { eventLine } = require('../lib/program/events-render');
const { boardLaneLiveness } = require('../lib/api/programs/parts/04-board-deps');
const programsApi = require('../lib/api/programs');
const { createProgramStore } = require('../lib/storage/program-store');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// Invented ids only: the lane, its session and the block code are all fixtures.
const LANE_SESSION = 'sess-tl-quarantined';
const PARKED_SESSION = 'sess-tl-parked';
const BLOCK = Object.freeze({
  code: 'resume_no_frame',
  message: 'Claude did not reach its composer after the resume.',
  deterministic: false,
  dialog: 'add_dir_trust',
});

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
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

// The runtime bearer lib/runtime-goal-api.js resolves: set for one test, environment restored after
// (Never at module top level).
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

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

// A db double in the shape server/init/14.js configures: program tables on the wrapped handle, every
// write through the store's single owner-mutation action.
function makeDbModule() {
  const { db, store } = openStore();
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

/** A program with TWO lanes: one quarantined, one parked (the previous verdict, kept honest). */
function seedTwoLanes(dbModule) {
  const programId = dbModule.programStoreMutate('programCreate', {
    slug: 'prog-lane-blocked', title: 'Program Lane Blocked', emCtmSessionId: 'sess-em',
    charterJson: '{"goal_md":"ship"}', createdAt: '2026-11-16T00:00:00.000Z',
  }).id;
  const blocked = dbModule.programStoreMutate('programLaneCreate', {
    programId, slug: 'lane-blocked', title: 'Program/lane-blocked', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: LANE_SESSION, createdAt: '2026-11-16T00:00:00.000Z',
  }).ticket_id;
  const parked = dbModule.programStoreMutate('programLaneCreate', {
    programId, slug: 'lane-parked', title: 'Program/lane-parked', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: PARKED_SESSION, createdAt: '2026-11-16T00:00:00.000Z',
  }).ticket_id;
  dbModule.programStoreMutate('programMemberUpsert', {
    ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: '2026-11-16T00:00:00.000Z',
  });
  return { programId, blocked, parked };
}

/** The runtime records the server scope would hold: both are the parker's placeholder. */
function runtimeSessions() {
  return {
    [LANE_SESSION]: { id: LANE_SESSION, _restoreDeferred: true, _lifecycleState: 'parked', _parkedAt: 1763000000000, _parkReason: 'resume-quarantine' },
    [PARKED_SESSION]: { id: PARKED_SESSION, _restoreDeferred: true, _lifecycleState: 'parked', _parkedAt: 1763000000000, _parkReason: 'rss-budget' },
  };
}

/** The store reader server/init/14.js injects: `getSessionResumeBlocked`, keyed by session id. */
function blockStore(records = { [LANE_SESSION]: BLOCK }) {
  return (id) => records[String(id)] || null;
}

// =============================================================================================
// laneLiveness — the block outranks the park verdicts, and nothing else changed
// =============================================================================================

describe('laneLiveness(session, { resumeBlockOf })', () => {
  test('a block record reads `blocked` with its code, message and dialog — park stamps intact', () => {
    const value = laneLiveness(runtimeSessions()[LANE_SESSION], { resumeBlockOf: blockStore() });
    assert.deepEqual(value, {
      state: 'blocked',
      block_code: 'resume_no_frame',
      block_message: 'Claude did not reach its composer after the resume.',
      dialog: 'add_dir_trust',
      parked_at: 1763000000000,
      park_reason: 'resume-quarantine',
    });
  });

  test('a block with no dialog reads dialog:null, never the string "undefined"', () => {
    const value = laneLiveness({ id: LANE_SESSION, ptyProcess: {} }, { resumeBlockOf: blockStore({ [LANE_SESSION]: { code: 'missing_claude_transcript' } }) });
    assert.equal(value.state, 'blocked');
    assert.equal(value.block_code, 'missing_claude_transcript');
    assert.equal(value.block_message, null);
    assert.equal(value.dialog, null);
  });

  test('WITHOUT the reader the verdict is exactly what it was before (parked / deferred / live / absent)', () => {
    const sessions = runtimeSessions();
    assert.deepEqual(laneLiveness(sessions[LANE_SESSION]), {
      state: 'parked', parked_at: 1763000000000, park_reason: 'resume-quarantine',
    });
    // The same session WITH a reader that knows no block keeps the park verdict.
    assert.equal(laneLiveness(sessions[LANE_SESSION], { resumeBlockOf: () => null }).state, 'parked');
    assert.equal(laneLiveness({ id: 's', ptyProcess: {} }, { resumeBlockOf: blockStore() }).state, 'live');
    assert.deepEqual(laneLiveness(undefined, { resumeBlockOf: blockStore() }), { state: 'absent', parked_at: null, park_reason: null });
  });

  test('a reader that throws reads as "no block" — the board still answers', () => {
    const value = laneLiveness(runtimeSessions()[PARKED_SESSION], {
      resumeBlockOf: () => { throw new Error('store unavailable'); },
    });
    assert.equal(value.state, 'parked');
  });
});

// =============================================================================================
// computeLaneStage — `blocked`, never `parked`
// =============================================================================================

describe('computeLaneStage maps a blocked liveness to stage `blocked`', () => {
  const lane = { ctmSessionId: LANE_SESSION };
  const blocked = { state: 'blocked', block_code: 'resume_no_frame', dialog: 'add_dir_trust' };

  test('stage blocked carries the code and the dialog, and is NOT parked', () => {
    const stage = computeLaneStage(lane, [], () => false, null, blocked);
    assert.deepEqual(stage, { stage: 'blocked', block_code: 'resume_no_frame', dialog: 'add_dir_trust' });
    assert.notEqual(stage.stage, 'parked');
  });

  test('an unnamed dialog is null, not missing', () => {
    const stage = computeLaneStage(lane, [], () => false, null, { state: 'blocked', block_code: 'resume_no_frame' });
    assert.deepEqual(stage, { stage: 'blocked', block_code: 'resume_no_frame', dialog: null });
  });

  test('a parked liveness is untouched — the park rule still owns it', () => {
    assert.deepEqual(computeLaneStage(lane, [], () => false, null, { state: 'parked' }), { stage: 'parked' });
  });

  test('the earlier rows (ended / person / waiting) keep their priority over `blocked`', () => {
    assert.deepEqual(computeLaneStage({ ...lane, ended: { at: '2026-11-16T00:00:00.000Z' } }, [], () => false, null, blocked), { stage: 'ended' });
    assert.deepEqual(computeLaneStage(lane, [{ state: 'ready', at: '2026-11-16T00:00:00.000Z' }], () => false, null, blocked), { stage: 'person', action: 'review' });
    assert.deepEqual(
      computeLaneStage(lane, [{ state: 'waiting', waitingOn: { kind: 'em', question_id: 'q_1' }, at: '2026-11-16T00:00:00.000Z' }], () => false, null, blocked),
      { stage: 'waiting', waiting_on: { kind: 'em', question_id: 'q_1' } },
    );
  });
});

// =============================================================================================
// the board row — through the production reader and the HTTP door
// =============================================================================================

describe('the board shows the block', () => {
  test('buildBoard over the production reader: stage blocked + code, the parked lane unchanged', () => {
    const dbModule = makeDbModule();
    const { programId, blocked, parked } = seedTwoLanes(dbModule);
    programsApi.configure({ dbModule, getSession: (id) => runtimeSessions()[String(id)] || null, resumeBlockOf: blockStore() });

    const board = buildBoard(dbModule.db, programId, { laneLiveness: boardLaneLiveness });
    const blockedRow = board.lanes.find((row) => row.ticket_id === blocked);
    const parkedRow = board.lanes.find((row) => row.ticket_id === parked);

    assert.equal(blockedRow.liveness.state, 'blocked');
    assert.equal(blockedRow.liveness.block_code, 'resume_no_frame');
    assert.deepEqual(blockedRow.stage, { stage: 'blocked', block_code: 'resume_no_frame', dialog: 'add_dir_trust' });
    assert.equal(parkedRow.stage.stage, 'parked', 'a lane with NO block record keeps its park verdict');
  });

  test('GET /api/programs/:id/board answers the blocked row (the door the MCP tool calls)', async () => {
    const dbModule = makeDbModule();
    const { programId, blocked } = seedTwoLanes(dbModule);
    programsApi.configure({ dbModule, getSession: (id) => runtimeSessions()[String(id)] || null, resumeBlockOf: blockStore() });

    const res = responseRecorder();
    await programsApi._handlers().handleGetBoard({ headers: {} }, res, programId);
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    const row = body.lanes.find((lane) => lane.ticket_id === blocked);
    assert.deepEqual(row.stage, { stage: 'blocked', block_code: 'resume_no_frame', dialog: 'add_dir_trust' });
  });

  test('no block store wired → the board is the previous board (parked), never a fabricated block', async () => {
    const dbModule = makeDbModule();
    const { programId, blocked } = seedTwoLanes(dbModule);
    programsApi.configure({ dbModule, getSession: (id) => runtimeSessions()[String(id)] || null });

    const res = responseRecorder();
    await programsApi._handlers().handleGetBoard({ headers: {} }, res, programId);
    const row = JSON.parse(res.body).lanes.find((lane) => lane.ticket_id === blocked);
    assert.equal(row.liveness.state, 'parked');
    assert.equal(row.stage.stage, 'parked');
  });
});

// =============================================================================================
// laneMessage's `delivery` verdict
// =============================================================================================

describe('laneMessage says what happens to the message', () => {
  function opsDeps(extra = {}) {
    const { db, store } = openStore();
    return {
      deps: {
        db,
        mutate: store.mutate,
        staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
        now: () => new Date('2026-11-16T00:00:00.000Z'),
        ...extra,
      },
      db,
      store,
    };
  }

  /** ONE program (so `sess-em` is its EM for every lane) with one lane per session id. */
  function seedLanes(db, store, sessionIds) {
    const programId = store.mutate('programCreate', {
      slug: 'prog-lane-blocked', title: 'Program Lane Blocked', emCtmSessionId: 'sess-em',
      charterJson: '{"goal_md":"ship"}', createdAt: '2026-11-16T00:00:00.000Z',
    }).id;
    store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: '2026-11-16T00:00:00.000Z' });
    return sessionIds.map((sessionId, index) => store.mutate('programLaneCreate', {
      programId, slug: `lane-${index + 1}`, title: `Program/lane-${index + 1}`, laneClass: 'implementation',
      whySession: 'multi_wp', ctmSessionId: sessionId, createdAt: '2026-11-16T00:00:00.000Z',
    }).ticket_id);
  }

  test('a quarantined lane: ok, the event id, and delivery.lane_blocked with the code and the ONE fix', async () => {
    const { db, store, deps } = opsDeps({
      laneLiveness: (id) => laneLiveness(runtimeSessions()[String(id)] || null, { resumeBlockOf: blockStore() }),
    });
    const [ticketId] = seedLanes(db, store, [LANE_SESSION]);

    const result = await laneMessage({ callerSessionId: 'sess-em', ticketId, text: 'GO: land it' }, deps);
    assert.ok(Number.isFinite(result.event_id), 'the message is still enqueued — refusing would lose the text');
    assert.deepEqual(result.delivery, {
      state: 'lane_blocked',
      block_code: 'resume_no_frame',
      next: 'This message will not reach the lane while it is blocked: call memda_program_lane_resume({ticket_id}) to clear the block, then send the message again',
    });
  });

  test('a live lane is `queued`; a session with no runtime record is `lane_absent`', async () => {
    const { db, store, deps } = opsDeps({
      laneLiveness: (id) => (String(id) === 'sess-tl-live' ? { state: 'live' } : { state: 'absent' }),
    });
    const [live, gone] = seedLanes(db, store, ['sess-tl-live', 'sess-tl-gone']);

    assert.deepEqual((await laneMessage({ callerSessionId: 'sess-em', ticketId: live, text: 'hi' }, deps)).delivery, { state: 'queued' });
    assert.deepEqual((await laneMessage({ callerSessionId: 'sess-em', ticketId: gone, text: 'hi' }, deps)).delivery, { state: 'lane_absent' });
  });

  test('a caller that wired ONLY the block store still gets lane_blocked', async () => {
    const { db, store, deps } = opsDeps({ resumeBlockOf: blockStore() });
    const [ticketId] = seedLanes(db, store, [LANE_SESSION]);
    const result = await laneMessage({ callerSessionId: 'sess-em', ticketId, text: 'GO' }, deps);
    assert.equal(result.delivery.state, 'lane_blocked');
    assert.equal(result.delivery.block_code, 'resume_no_frame');
  });

  test('no readers at all → `queued` (today\'s answer, and the existing op tests stay green)', async () => {
    const { db, store, deps } = opsDeps();
    const [ticketId] = seedLanes(db, store, [LANE_SESSION]);
    assert.deepEqual((await laneMessage({ callerSessionId: 'sess-em', ticketId, text: 'GO' }, deps)).delivery, { state: 'queued' });
  });

  test('a READER fault is `queued`, never a 500 — the message is already enqueued by then', async () => {
    const { db, store, deps } = opsDeps({ laneLiveness: () => { throw new Error('runtime map unavailable'); } });
    const [ticketId] = seedLanes(db, store, [LANE_SESSION]);
    const result = await laneMessage({ callerSessionId: 'sess-em', ticketId, text: 'GO' }, deps);
    assert.ok(Number.isFinite(result.event_id), 'the message really was written');
    assert.deepEqual(result.delivery, { state: 'queued' });
  });
});

// =============================================================================================
// the HTTP route passes `delivery` through (the same door the MCP tool calls)
// =============================================================================================

describe('POST /api/programs/lanes/:ticket/message carries delivery', () => {
  test('a blocked lane answers ok:true with delivery.lane_blocked, and the inbox is the CALLER\'s own', async () => {
    const dbModule = makeDbModule();
    const { programId, blocked } = seedTwoLanes(dbModule);
    const inbox = { count: 1, text: 'one update', event_ids: [7], remaining: 0 };
    const calls = [];
    programsApi.configure({
      dbModule,
      getSession: (id) => runtimeSessions()[String(id)] || null,
      resumeBlockOf: blockStore(),
      eventRouter: {
        enqueue: (args) => { calls.push({ door: 'enqueue', args }); return 21; },
        takeInbox: (args) => { calls.push({ door: 'takeInbox', args }); return inbox; },
      },
    });
    dbModule.programStoreMutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: '2026-11-16T00:00:00.000Z' });

    const res = responseRecorder();
    await withRuntimeToken('the-token', () => programsApi._handlers().handlePostLaneMessage(
      jsonReq({ ctm_session_id: 'sess-em', text: 'GO: land it' }, { bearer: 'the-token' }), res, blocked,
    ));

    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.event_id, 21, 'the message still enqueues exactly one event');
    assert.deepEqual(body.delivery, {
      state: 'lane_blocked',
      block_code: 'resume_no_frame',
      next: 'This message will not reach the lane while it is blocked: call memda_program_lane_resume({ticket_id}) to clear the block, then send the message again',
    });
    assert.deepEqual(body.inbox, inbox, 'the inbox is the caller\'s own pending updates');
    assert.deepEqual(calls.find((call) => call.door === 'takeInbox').args, { target: 'sess-em', notBeforeMs: 0 });
  });

  test('a lane with no block record answers `queued`', async () => {
    const dbModule = makeDbModule();
    const { programId, parked } = seedTwoLanes(dbModule);
    programsApi.configure({
      dbModule,
      getSession: (id) => runtimeSessions()[String(id)] || null,
      resumeBlockOf: blockStore(),
      eventRouter: { enqueue: () => 22, takeInbox: () => ({ count: 0, event_ids: [], remaining: 0 }) },
    });
    dbModule.programStoreMutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: '2026-11-16T00:00:00.000Z' });

    const res = responseRecorder();
    await withRuntimeToken('the-token', () => programsApi._handlers().handlePostLaneMessage(
      jsonReq({ ctm_session_id: 'sess-em', text: 'GO' }, { bearer: 'the-token' }), res, parked,
    ));
    assert.deepEqual(JSON.parse(res.body).delivery, { state: 'queued' });
  });
});

// =============================================================================================
// The rendered line names the code and the ONE fix
// =============================================================================================

describe('a blocked lane.stage renders `blocked: <code> (<dialog>) — call memda_program_lane_resume`', () => {
  test('with the dialog', () => {
    const line = eventLine({ kind: 'lane.stage', payload: { slug: 'lane-blocked', stage: 'blocked', block_code: 'resume_no_frame', dialog: 'add_dir_trust' } });
    assert.equal(line, 'lane lane-blocked: blocked: resume_no_frame (add_dir_trust) — call memda_program_lane_resume({ticket_id})');
  });

  test('without one, and every other stage is byte-for-byte unchanged', () => {
    assert.equal(
      eventLine({ kind: 'lane.stage', payload: { slug: 'lane-blocked', stage: 'blocked', block_code: 'resume_no_frame' } }),
      'lane lane-blocked: blocked: resume_no_frame — call memda_program_lane_resume({ticket_id})',
    );
    assert.equal(
      eventLine({ kind: 'lane.stage', payload: { slug: 'lane-one', stage: 'parked' } }),
      'lane lane-one: parked',
    );
  });
});

// =============================================================================================
// The extracted reader kept 02-handle-post.js inside its line budget
// =============================================================================================

test('02-handle-post.js stays inside its 1 500-line budget with boardLaneLiveness extracted', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'programs', 'parts', '02-handle-post.js'), 'utf8');
  const lines = source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
  assert.ok(lines <= 1500, `02-handle-post.js is ${lines} lines (max 1500)`);
  assert.match(source, /require\('\.\/04-board-deps'\)/, 'and it reads the reader from the extracted module');
});
