'use strict';

// @test-inputs: ../lib/program/tl-forward.js ../lib/program/peer-handlers.js ../lib/program/peer-transport.js ../lib/program/pool-flag.js ../lib/program/store-read.js ../lib/program/push-guard.js ../lib/program/membership.js ../lib/program/report.js ../lib/program/grants.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v66-program-peer.js ../lib/api/programs.js ../lib/api/permissions.js ../lib/api/session-asks.js ../lib/api-router.js ../lib/approval-hook.js ../lib/claude-approval-hook-route.js ./helpers/git-repo-fixture.js

// The TL's program routes, forwarded to the machine that holds the program.
//
//   * a TL adopted onto machine B calls POST /api/programs/lanes/report: B has no local
//     `program_members` row, so its route hook forwards ONE `program.call` op to A, where the
//     REAL route runs and the report row lands;
//   * a grant requested by that TL, approved on A, is readable from B through the same forward
//     (`/api/programs/_internal/member-grants`) — and A unreachable is a REFUSAL (`ok:false`),
//     never an empty allow;
//   * one `delivery_id` = one applied call;
//   * `dispatchInternal` is unreachable from HTTP: a forged `x-ctm-program-via` header grants
//     nothing, a `viaMachine` field on the op's args is ignored (the hub-attested `callCtx` is
//     the only caller identity), and no route table contains the internal path.
//
// TIER: unit. Machine A is configured through the real lib/api/programs.js (configure/register) and
// its `program.call` op runs the real `dispatchInternal`; machine B is the member machine. No port,
// no child process.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const { makeGitRepo } = require('./helpers/git-repo-fixture');
const programsApi = require('../lib/api/programs');
const permissionsApi = require('../lib/api/permissions');
const sessionAsksApi = require('../lib/api/session-asks');
const approvalHook = require('../lib/approval-hook');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
const { createProgramStore } = require('../lib/storage/program-store');
const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');
const { registerProgramOps, sendToMachine } = require('../lib/program/peer-transport');
const { programPoolEnabled } = require('../lib/program/pool-flag');
const membership = require('../lib/program/membership');
const pushGuard = require('../lib/program/push-guard');
const tlForward = require('../lib/program/tl-forward');

const AT_MS = Date.parse('2026-11-10T00:00:00.000Z');
const INST_A = 'inst-home-a';
const INST_B = 'inst-box-b';
const EM = 'sess-em';
const TL = 'sess-tl';
const PROGRAM = 'prg-1';
const TICKET = 'lane_x1';

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// The program route table is registered ONCE (a second register() is a duplicate-route error); the
// db double behind it is swapped per test, exactly as a machine's own api module sees it.
test.before(() => {
  programsApi.register();
});

/** Point lib/api/programs.js at one machine's program store (the HOME of the program under test). */
function configureHome(machineA) {
  programsApi.configure({
    dbModule: {
      dbFor: () => machineA.db,
      getDomainDb: () => machineA.db,
      programStoreMutate: (op, args) => machineA.mutate(op, args),
      getSetting: (_key, fallback) => fallback,
      setSetting: () => {},
      flushWal: () => {},
    },
  });
  return machineA;
}

// --- machines ---------------------------------------------------------------------------------------

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

/**
 * One machine, with the op handlers server/init/13.js installs. `dispatchInternal` is machine A's
 * real `lib/api/programs.js#dispatchInternal`; the default records into `machine.received` so a test
 * can watch what the `program.call` receiver was handed.
 */
function buildMachine({ instanceId, dispatchInternal = null }) {
  const { db, store } = openStore();
  const ops = new Map();
  const sessions = new Map();
  let clock = AT_MS;
  const machine = {
    instanceId,
    db,
    ops,
    sessions,
    registerOp: (name, def) => ops.set(String(name), def),
    session: (id) => {
      sessions.set(String(id), { id: String(id), status: 'active' });
      return machine;
    },
    now: () => clock,
    advance: (ms) => { clock += ms; },
    mutate: (op, args) => store.mutate(op, args),
    rows: (sql, ...params) => db.prepare(sql).all(...params),
    row: (sql, ...params) => db.prepare(sql).get(...params),
    sql: (sql, ...params) => db.prepare(sql).run(...params),
    // The `program.call` receiver. A real machine binds lib/api/programs.js#dispatchInternal; a test
    // that wants to watch the call it receives records into `received` instead.
    received: [],
    dispatchRef: {
      fn: async (args) => {
        machine.received.push(args);
        return { status: 200, payload: { ok: true, from: instanceId } };
      },
    },
  };
  const handlers = createProgramPeerHandlers({
    db,
    mutate: (op, args) => machine.mutate(op, args),
    getSession: (id) => sessions.get(String(id)) || null,
    dispatchInternal: dispatchInternal || ((args) => machine.dispatchRef.fn(args)),
    now: () => machine.now(),
  });
  registerProgramOps(machine, { handlers });
  return machine;
}
function buildTransport({ machines, down = new Set() }) {
  const calls = [];
  const boxes = new Map();
  const route = async (fromInstanceId, request) => {
    calls.push({ from: fromInstanceId, ...request });
    if (down.has(String(request.machine))) {
      return { ok: false, error: { code: 'hub_unreachable', message: `${request.machine} is asleep` } };
    }
    const target = machines.get(String(request.machine));
    if (!target) return { ok: false, error: { code: 'hub_unreachable', message: 'unknown machine' } };
    const def = target.ops.get(String(request.op));
    if (!def) return { ok: false, error: { code: 'op_unknown', message: String(request.op) } };
    try {
      const result = await def.run(request.args || {}, {
        machineInstanceId: String(fromInstanceId),
        callerSessionId: String(request.callerSessionId || ''),
        op: String(request.op),
        tier: 'none',
        now: target.now(),
      });
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: { code: 'op_failed', message: String((error && error.message) || error) } };
    }
  };
  const boxFor = (fromInstanceId) => {
    const key = String(fromInstanceId);
    if (!boxes.has(key)) boxes.set(key, { call: (request) => route(key, request) });
    return boxes.get(key);
  };
  return { calls, boxFor, ops: (name) => calls.filter((call) => call.op === name) };
}

// --- the member machine's route hook -----------------------------------------------------------------

function responseRecorder() {
  return {
    status: 0,
    headersSent: false,
    payload: null,
    writeHead(status) { this.status = Number(status); this.headersSent = true; },
    end(body) {
      this.headersSent = true;
      if (body === undefined || body === null) return;
      try {
        this.payload = JSON.parse(String(body));
      } catch {
        this.payload = { raw: String(body) };
      }
    },
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function jsonReq(payload, sessionId) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', ...(sessionId ? { 'x-ctm-session-id': sessionId } : {}) };
  return req;
}

/** One wrapped route, as lib/api/programs.js#register wires it. */
function memberDoor(machineB, transport, { localHandler = () => 'LOCAL' } = {}) {
  const routes = tlForward.wrapRoutes(
    [{ method: 'POST', path: '/api/programs/lanes/report', handler: localHandler }],
    {
      enabled: () => true,
      db: () => machineB.db,
      readBody,
      respond: (res, status, payload) => {
        res.writeHead(status);
        res.end(JSON.stringify(payload));
        return payload;
      },
      sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: transport.boxFor(machineB.instanceId) }),
      selfInstanceId: () => machineB.instanceId,
    },
  );
  return routes[0];
}

/** B's claim: written by the real join op, so the row under test is production-shaped. */
async function adoptOnB(machineB, transport) {
  machineB.session(TL);
  const answer = await sendToMachine({
    machineInstanceId: INST_B,
    callerSessionId: EM,
    op: 'program.join',
    args: {
      delivery_id: `${INST_A}:join:1`,
      program_id: PROGRAM,
      ticket_id: TICKET,
      target: TL,
      lane_slug: 'lane-x',
      label: 'prog-pool',
      brief_text: '# Lane brief\n',
      home_instance_id: INST_A,
      member_revision: 1,
    },
  }, { hubBridgeBox: transport.boxFor(INST_A) });
  assert.equal(answer.ok, true, 'the join reached B');
  assert.equal(answer.result.joined, true);
  return answer;
}

function seedHome(machineA) {
  machineA.mutate('programCreate', { id: PROGRAM, title: 'prog-pool', emCtmSessionId: EM, createdAt: new Date(AT_MS).toISOString() });
  machineA.mutate('programLaneCreate', {
    ticketId: TICKET,
    programId: PROGRAM,
    slug: 'lane-x',
    title: 'lane-x',
    laneClass: 'implementation',
    whySession: 'repo_home',
    repoRoot: '/repo/a',
    ctmSessionId: TL,
    machineId: INST_B,
    createdAt: new Date(AT_MS).toISOString(),
  });
  machineA.mutate('programMemberUpsert', { ctmSessionId: TL, programId: PROGRAM, role: 'tl', ticketId: TICKET, joinedAt: new Date(AT_MS).toISOString() });
}

// --- the report door crosses to the home --------------------------------------------------------------

test('a TL on B reports through its own route door and the row lands on A', async () => {
  const machineA = configureHome(buildMachine({ instanceId: INST_A, dispatchInternal: (args) => programsApi.dispatchInternal(args) }));
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await adoptOnB(machineB, transport);

  let localCalls = 0;
  const door = memberDoor(machineB, transport, { localHandler: () => { localCalls += 1; return 'LOCAL'; } });
  const res = responseRecorder();
  await door.handler(jsonReq({ ctm_session_id: TL, state: 'ready', summary: 'forwarded report' }, TL), res, new URL('http://ctm.test/api/programs/lanes/report'));

  assert.equal(res.status, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.ok, true);
  assert.equal(localCalls, 0, 'the local handler never ran: the program is not on this machine');

  const calls = transport.ops('program.call');
  assert.equal(calls.length, 1, 'exactly one program.call');
  assert.equal(calls[0].machine, INST_A, 'addressed to the claim home');
  assert.equal(calls[0].callerSessionId, TL, 'the caller is the TL');
  assert.equal(calls[0].args.method, 'POST');
  assert.equal(calls[0].args.path, '/api/programs/lanes/report');
  assert.equal(calls[0].args.body.ctm_session_id, TL);
  assert.match(String(calls[0].args.delivery_id), new RegExp(`^${INST_B}:call:`), 'a stable delivery id');

  const reports = machineA.rows('SELECT * FROM program_reports ORDER BY id');
  assert.equal(reports.length, 1, 'the report row is on A');
  assert.equal(reports[0].ctm_session_id, TL);
  assert.equal(reports[0].ticket_id, TICKET);
  assert.equal(reports[0].state, 'ready');
  assert.equal(reports[0].summary, 'forwarded report');
  assert.equal(machineB.row('SELECT COUNT(*) AS n FROM program_reports').n, 0, 'and not on B');
});

test('a member session WITH a local program row is served locally — today path, untouched', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  // B has its OWN programs + program_members row for TL: nothing is forwarded (the EM's own machine,
  // or a lane re-seated here).
  machineB.mutate('programCreate', { id: PROGRAM, title: 'prog-pool', emCtmSessionId: EM, createdAt: new Date(AT_MS).toISOString() });
  machineB.mutate('programMemberUpsert', { ctmSessionId: TL, programId: PROGRAM, role: 'tl', ticketId: TICKET, joinedAt: new Date(AT_MS).toISOString() });

  let localCalls = 0;
  const door = memberDoor(machineB, transport, { localHandler: () => { localCalls += 1; return 'LOCAL'; } });
  const res = responseRecorder();
  const out = await door.handler(jsonReq({ ctm_session_id: TL }, TL), res, new URL('http://ctm.test/api/programs/lanes/report'));
  assert.equal(out, 'LOCAL');
  assert.equal(localCalls, 1);
  assert.equal(transport.calls.length, 0, 'nothing was put on the wire');
});

test('with CTM_PROGRAM_POOL=0 the hook is inert and the local handler runs', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await adoptOnB(machineB, transport);

  const previous = process.env.CTM_PROGRAM_POOL;
  process.env.CTM_PROGRAM_POOL = '0';
  try {
    assert.equal(programPoolEnabled(), false);
    let localCalls = 0;
    const door = memberDoor(machineB, transport, { localHandler: () => { localCalls += 1; return 'LOCAL'; } });
    const out = await door.handler(jsonReq({ ctm_session_id: TL }, TL), responseRecorder(), new URL('http://ctm.test/api/programs/lanes/report'));
    assert.equal(out, 'LOCAL');
    assert.equal(localCalls, 1);
    assert.equal(transport.ops('program.call').length, 0, 'the flag is read before anything else');
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = previous;
  }
});

test('a route outside the forwardable list is never forwarded, even with a claim', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await adoptOnB(machineB, transport);

  assert.equal(tlForward.matchesForwardable('POST', '/api/programs/lanes/report'), true);
  assert.equal(tlForward.matchesForwardable('POST', '/api/programs/_internal/member-grants'), false);
  assert.equal(tlForward.matchesForwardable('GET', '/api/programs/lanes/report'), false);
  assert.equal(tlForward.matchesForwardable('POST', '/api/sessions/delegate'), false);

  const routes = tlForward.wrapRoutes(
    [{ method: 'POST', path: '/api/sessions/delegate', handler: () => 'LOCAL' }],
    {
      enabled: () => true,
      db: () => machineB.db,
      readBody,
      respond: () => 'FORWARDED',
      sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: transport.boxFor(INST_B) }),
      selfInstanceId: () => INST_B,
    },
  );
  const out = await routes[0].handler(jsonReq({}, TL), responseRecorder(), new URL('http://ctm.test/api/sessions/delegate'));
  assert.equal(out, 'LOCAL');
  assert.equal(transport.ops('program.call').length, 0, 'nothing was forwarded');
});

test('an unreachable home is a REFUSAL, never a local fallback', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const down = new Set();
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]), down });
  seedHome(machineA);
  await adoptOnB(machineB, transport);
  down.add(INST_A);

  let localCalls = 0;
  const door = memberDoor(machineB, transport, { localHandler: () => { localCalls += 1; return 'LOCAL'; } });
  const res = responseRecorder();
  await door.handler(jsonReq({ ctm_session_id: TL }, TL), res, new URL('http://ctm.test/api/programs/lanes/report'));
  assert.equal(res.status, 503, 'machine_unreachable maps to 503');
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.code, 'machine_unreachable');
  assert.equal(localCalls, 0, 'never fall back to local handling');
});

// --- grants read through the forward ---------------------------------------------------------

function seedGrant(machineA, { id = 'grt_1', programId = PROGRAM, state = 'active' } = {}) {
  machineA.sql(`INSERT INTO program_grants
      (id, program_id, grantee_session_id, requested_by, action, target_json, quote, state, attestation_json,
       expires_at, max_uses, consumed_uses, result_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'git_push', '{}', 'go ahead', ?, '{}', ?, 1, 0, NULL, ?, ?)`,
  id, programId, `program:${programId}`, TL, state, '2026-11-11T00:00:00.000Z', new Date(AT_MS).toISOString(), new Date(AT_MS).toISOString());
}

test('the push guard reads the grant from the home through the same forward', async () => {
  const machineA = configureHome(buildMachine({ instanceId: INST_A, dispatchInternal: (args) => programsApi.dispatchInternal(args) }));
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  seedGrant(machineA);
  await adoptOnB(machineB, transport);

  const deps = {
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: transport.boxFor(INST_B) }),
    selfInstanceId: () => INST_B,
  };
  const claim = { homeInstanceId: INST_A };
  const answer = await tlForward.readRemoteGrants({ claim, callerSessionId: TL, programId: PROGRAM, deps });
  assert.equal(answer.ok, true);
  assert.equal(answer.grants.length, 1, 'the standing grant is visible from the member machine');
  assert.equal(answer.grants[0].id, 'grt_1');
  assert.equal(answer.grants[0].state, 'active');

  const call = transport.ops('program.call')[0];
  assert.equal(call.args.path, tlForward.MEMBER_GRANTS_PATH);
  assert.equal(call.args.query.program_id, PROGRAM);

  // A up, but no grant for this program: an EMPTY list, which the push guard reads as a denial. The
  // READY push targets ride along (the lane's report rows are the home's too, so the standing
  // path has its report here) — empty here, because this lane has reported nothing yet.
  machineA.sql('DELETE FROM program_grants');
  const none = await tlForward.readRemoteGrants({ claim, callerSessionId: TL, programId: PROGRAM, deps });
  assert.deepEqual(none, { ok: true, grants: [], readyTargets: [] });
});

test('an unreachable home answers {ok:false} — the push guard refuses (fail closed)', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const down = new Set();
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]), down });
  seedHome(machineA);
  seedGrant(machineA);
  await adoptOnB(machineB, transport);
  down.add(INST_A);

  const answer = await tlForward.readRemoteGrants({
    claim: { homeInstanceId: INST_A },
    callerSessionId: TL,
    programId: PROGRAM,
    deps: {
      sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: transport.boxFor(INST_B) }),
      selfInstanceId: () => INST_B,
    },
  });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'machine_unreachable');
  assert.equal(answer.grants, undefined, 'no grants are invented for an unknown machine');

  const noClaim = await tlForward.readRemoteGrants({ claim: null, callerSessionId: TL, programId: PROGRAM, deps: {} });
  assert.deepEqual(noClaim, { ok: false, code: 'no_home' });
});

// --- one delivery id, and no way in from HTTP --------------------------------------------------------

test('the same program.call delivery id runs the route once and is then answered from the inbox', async () => {
  const machineA = configureHome(buildMachine({ instanceId: INST_A, dispatchInternal: (args) => programsApi.dispatchInternal(args) }));
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await adoptOnB(machineB, transport);

  const args = {
    delivery_id: `${INST_B}:call:fixed-1`,
    method: 'POST',
    path: '/api/programs/lanes/report',
    query: {},
    body: { ctm_session_id: TL, state: 'progress', summary: 'once' },
  };
  const send = () => sendToMachine({ machineInstanceId: INST_A, callerSessionId: TL, op: 'program.call', args },
    { hubBridgeBox: transport.boxFor(INST_B) });
  const first = await send();
  machineA.advance(1_000);
  const second = await send();
  assert.equal(first.result.status, 200, JSON.stringify(first.result));
  assert.deepEqual(second.result, first.result, 'the STORED answer, delivered verbatim');
  assert.equal(machineA.row('SELECT COUNT(*) AS n FROM program_reports').n, 1, 'the route ran exactly once');
  assert.equal(machineA.row("SELECT COUNT(*) AS n FROM program_inbox WHERE kind = 'program.call'").n, 1);
});

test('the forwarded caller is the hub-attested callCtx, never a field on the op arguments', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  // machineA keeps the RECORDING receiver (buildMachine's default): this test watches the call.

  const answer = await sendToMachine({
    machineInstanceId: INST_A,
    callerSessionId: TL,
    op: 'program.call',
    args: {
      delivery_id: `${INST_B}:call:forged-1`,
      method: 'POST',
      path: '/api/programs/lanes/report',
      query: {},
      body: { ctm_session_id: EM },
      // A caller trying to name its own caller / machine: neither is read.
      callerSessionId: 'sess-forged',
      ctmProgramVia: 'inst-forged',
      viaMachine: 'inst-forged',
    },
  }, { hubBridgeBox: transport.boxFor(INST_B) });

  assert.equal(answer.ok, true);
  assert.equal(machineA.received.length, 1);
  assert.equal(machineA.received[0].callerSessionId, TL, 'the hub-attested caller wins');
  assert.equal(machineA.received[0].viaMachine, INST_B, 'the hub-attested calling machine wins');
});

test('dispatchInternal is not reachable as an HTTP route, and a forged via-header grants nothing', () => {
  // (a) No registered route table mentions the internal path.
  const tables = [programsApi.PROGRAM_ROUTES, programsApi.GRANT_ROUTES, programsApi.OPS_ROUTES, programsApi.STAFFING_ROUTES, programsApi.LANE_ROUTES, programsApi.RULING_ROUTES];
  for (const table of tables) {
    for (const route of Array.isArray(table) ? table : []) {
      const surface = String(route.path || (route.regex && route.regex.source) || '');
      assert.ok(!surface.includes('_internal'), `no route exposes ${surface}`);
    }
  }

  // (b) A socket-shaped request that forges the field `requireRuntimeBearer` honours is still refused:
  //     nothing reads `ctmProgramVia` off a request — it is stamped on the request dispatchInternal
  //     BUILDS.
  const res = responseRecorder();
  const req = jsonReq({ ctm_session_id: TL, state: 'ready', summary: 'forged' }, TL);
  req.headers['x-ctm-program-via'] = 'inst-home-a';
  programsApi.configure({ dbModule: { dbFor: () => null, getDomainDb: () => null, getSetting: (_k, d) => d, setSetting: () => {} } });
  programsApi._handlers().handlePostReport(req, res);
  return new Promise((resolve) => setImmediate(() => {
    assert.equal(res.status, 401, 'the runtime bearer is still required');
    assert.equal(res.payload.error, 'caller_unauthenticated');
    resolve();
  }));
});

test('dispatchInternal refuses a non-program path and a missing caller', async () => {
  programsApi.configure({ dbModule: { dbFor: () => null, getDomainDb: () => null, getSetting: (_k, d) => d, setSetting: () => {} } });
  assert.deepEqual(
    await programsApi.dispatchInternal({ method: 'GET', path: '/api/sessions', callerSessionId: TL }),
    { status: 404, payload: { ok: false, code: 'route_unknown' } },
  );
  assert.deepEqual(
    await programsApi.dispatchInternal({ method: 'GET', path: '/api/programs/staffing' }),
    { status: 400, payload: { ok: false, code: 'caller_required' } },
  );
});

test('refusalStatus: a named transport failure maps to a status, an unknown one to 502', () => {
  assert.equal(tlForward.refusalStatus('machine_unreachable'), 503);
  assert.equal(tlForward.refusalStatus('bridge_not_wired'), 503);
  assert.equal(tlForward.refusalStatus('caller_not_verified'), 403);
  assert.equal(tlForward.refusalStatus('args_too_large'), 413);
  assert.equal(tlForward.refusalStatus('something_new'), 502);
});

// --- the cycle-break contract (fail closed) -----------------------------------------------------------

test('a machine with no injected route runner REFUSES program.call instead of handling it locally', async () => {
  // lib/program/peer-handlers.js must not require lib/api/programs.js back (that edge is the
  // peer-handlers -> api/programs -> tl-forward -> peer-handlers cycle, whose ceiling in
  // tools/dependency-lint.js is 0), so the route runner is INJECTED — server/init/13.js is the one
  // production caller and does inject it. This is the machine that did not.
  const { db, store } = openStore();
  const bare = { ops: new Map(), now: () => AT_MS };
  bare.registerOp = (name, def) => bare.ops.set(String(name), def);
  registerProgramOps(bare, {
    handlers: createProgramPeerHandlers({
      db,
      mutate: (op, args) => store.mutate(op, args),
      getSession: () => null,
      now: () => AT_MS,
    }),
  });
  const transport = buildTransport({ machines: new Map([[INST_A, bare]]) });

  const answer = await sendToMachine({
    machineInstanceId: INST_A,
    callerSessionId: TL,
    op: 'program.call',
    args: { delivery_id: `${INST_B}:call:bare-1`, method: 'GET', path: '/api/programs/staffing', query: {}, body: {} },
  }, { hubBridgeBox: transport.boxFor(INST_B) });

  assert.equal(answer.ok, true, 'the op ran — a missing runner is an ANSWER, not a transport failure');
  assert.deepEqual(answer.result, {
    status: 503,
    payload: { ok: false, code: 'bridge_not_wired', message: 'this machine has no program route runner' },
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_inbox').get().n, 0, 'nothing was consumed');
});

// =====================================================================================================
// The claim-backed lane: grants and watches live on the program's home machine
// =====================================================================================================
//
// A CLAIM-BACKED lane holds neither its program's GRANT rows nor its program's WATCH rows: both
// live on the machine that homed the program. So
//
//   * a grant approved on A is what B's push guard decides on, and the ONE use is spent on A
//     (the row state/uses change there, and only there);
//   * an unreachable A is a DENIAL with its own reason code — never a local fallback;
//   * a consume that fails after a positive read is a DENIAL, and a one-shot grant cannot be spent
//     twice (the second push sees the home's row already consumed);
//   * a LOCAL, non-claim lane's verdicts are byte-for-byte what they were (and nothing at all goes
//     on the wire);
//   * the two watch rows land on A when a claim-backed caller invokes them, and the local caller's
//     behaviour is untouched.
//
// TIER: unit, same fakes as above. The one real process is `git` inside a temp repo (the guard's own
// `resolve` reads it through lib/api/permissions.js#gitResolver), created under os.tmpdir().

const TEMP_DIRS = [];
test.after(() => {
  for (const dir of TEMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* REPORT: best-effort temp cleanup */ }
  }
});

const REMOTE_URL = 'https://box.example.com/o/r.git';
// One delivery id per call: the once-only inbox is per id, so two calls must not share one.
let callSeq = 0;
const nextDeliveryId = (from) => `${from}:call:test-${(callSeq += 1)}`;

/** A throwaway git repo whose `origin` is REMOTE_URL, on a branch named `main`.
 *  The spawn itself lives in tests/helpers/git-repo-fixture.js: a git spawn in a `tests/**.test.js`
 *  file is an integration/e2e placement signal (tools/classify-test-tier.js), and this file is unit
 *  tier. Its env is routed through tools/git-test-env.js#sanitizedGitEnv() inside that helper. */
function mkRepo() {
  const repo = makeGitRepo({ remoteUrl: REMOTE_URL, prefix: 'ctm-tl-forward-repo-' });
  TEMP_DIRS.push(repo.dir);
  return repo;
}

/** A program-wide STANDING grant on A: grantee is the PROGRAM, target names remote + ref. */
function seedStandingGrant(machineA, { id = 'grt_standing', ref = 'refs/heads/main', maxUses = 1, expiresAt = '2099-01-01T00:00:00.000Z' } = {}) {
  machineA.sql(`INSERT INTO program_grants
      (id, program_id, grantee_session_id, requested_by, action, target_json, quote, state, attestation_json,
       expires_at, max_uses, consumed_uses, result_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'git_push', ?, ?, 'active', '{}', ?, ?, 0, NULL, ?, ?)`,
  id, PROGRAM, `program:${PROGRAM}`, EM, JSON.stringify({ remote_url: REMOTE_URL, ref, standing: true }),
  'from now on, keep pushing; the sha is on the ready report', expiresAt, maxUses,
  new Date(AT_MS).toISOString(), new Date(AT_MS).toISOString());
}

/** The lane's READY report, written on A through the SAME forward the report route uses (the row is
 *  the home's). */
async function reportReadyOnHome(transport, { sha, summary = 'ready to push' }) {
  const answer = await sendToMachine({
    machineInstanceId: INST_A,
    callerSessionId: TL,
    op: 'program.call',
    args: {
      delivery_id: nextDeliveryId(INST_B),
      method: 'POST',
      path: '/api/programs/lanes/report',
      query: {},
      body: { ctm_session_id: TL, state: 'ready', summary, push: { remote_url: REMOTE_URL, ref: 'refs/heads/main', sha } },
    },
  }, { hubBridgeBox: transport.boxFor(INST_B) });
  assert.equal(answer.ok, true, 'the READY report reached A');
  assert.equal(answer.result.status, 200, JSON.stringify(answer.result));
  return answer.result;
}

/** lib/api/permissions.js, configured for machine B — the member machine the hook runs on. */
function configureMemberHook(machineB, transport, overrides = {}) {
  permissionsApi.configure({
    now: () => AT_MS,
    findLiveSessionByAnyId: () => null,
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => 'ask',
    recordSessionDiagnostic: () => {},
    approvalAgent: {
      decideApproval: async () => ({
        decision: 'ask', decidedBy: 'verifier', riskLevel: 'medium',
        reason: 'needs review', reasonCode: 'verifier_offgoal_side_effect',
      }),
    },
    dbModule: {
      dbFor: () => machineB.db,
      getDomainDb: () => machineB.db,
      programStoreMutate: (op, args) => machineB.mutate(op, args),
      addApprovalDecision: async () => 1,
    },
    // The ONE peer bundle seam (lib/api/programs.js#configure's `peerDeps`): an in-process transport.
    peerDeps: {
      sendToMachine: (request) => sendToMachine(request, { hubBridgeBox: transport.boxFor(INST_B) }),
      selfInstanceId: () => INST_B,
    },
    logError: () => {}, logWarn: () => {}, logInfo: () => {},
    ...overrides,
  });
}

/** The PreToolUse payload a `git push` in the lane's cwd produces. */
function pushPayload(cwd) {
  return {
    session_id: TL, cwd, tool_name: 'Bash',
    tool_input: { command: 'git push origin main' }, permission_mode: 'default',
  };
}

/** Drive lib/api/permissions.js#handleApprovalHook and return what the agent would be told. */
async function runHook(payload) {
  const body = JSON.stringify(payload);
  const res = {
    status: 0, body: '',
    writeHead(status) { this.status = status; return this; },
    end(value) { this.body = String(value == null ? '' : value); return this; },
  };
  await new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) {
        if (event === 'data') cb(body);
        if (event === 'end') Promise.resolve(cb()).then(resolve);
      },
    }, res);
  });
  return res;
}

test('a LOCAL member row still WINS over a claim — `home` stays unset', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await adoptOnB(machineB, transport);
  // A stale/duplicate claim AND a local membership row: the local row is the truth here — the
  // claim only ever answers "no local member row", which is what keeps every local lane on today's path.
  machineB.mutate('programCreate', { id: PROGRAM, title: 'prog-pool', emCtmSessionId: EM, createdAt: new Date(AT_MS).toISOString() });
  machineB.mutate('programMemberUpsert', { ctmSessionId: TL, programId: PROGRAM, role: 'tl', ticketId: TICKET, joinedAt: new Date(AT_MS).toISOString() });
  const context = membership.programContextFor(TL, { dbModule: { dbFor: () => machineB.db, getDomainDb: () => machineB.db } });
  assert.equal(context.programId, PROGRAM);
  assert.equal(context.home, undefined, 'a local member context carries no home — the local path is unchanged');
});

test('a claim-backed lane on B IS a program lane whose `home` is the machine that holds it', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await adoptOnB(machineB, transport);

  // lib/api/program/membership.js#programContextFor is the ONLY reader `programLane` uses, and a claim
  // is its last resort — so this pins the production reader (not a copy of the SQL).
  const dbModule = { dbFor: () => machineB.db, getDomainDb: () => machineB.db };
  const context = membership.programContextFor(TL, { dbModule });
  assert.equal(context.home, INST_A, 'the claim names the home machine');
  assert.equal(context.role, 'tl');
  assert.equal(context.programId, PROGRAM);
  assert.equal(machineB.row('SELECT COUNT(*) AS n FROM program_members').n, 0, 'and B has no member row of its own');
});

test('a standing grant on A lets B\'s push guard allow, and the ONE use is spent on A', async () => {
  const machineA = configureHome(buildMachine({ instanceId: INST_A, dispatchInternal: (args) => programsApi.dispatchInternal(args) }));
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  seedStandingGrant(machineA, { maxUses: 1 });
  await adoptOnB(machineB, transport);
  const { dir, sha } = mkRepo();
  await reportReadyOnHome(transport, { sha });
  assert.equal(machineA.row('SELECT COUNT(*) AS n FROM program_reports').n, 1, 'the READY report is A\'s row');
  assert.equal(machineB.row('SELECT COUNT(*) AS n FROM program_reports').n, 0);

  configureMemberHook(machineB, transport);
  // The push itself is the only call under test from here on: the READY report above already crossed.
  transport.calls.length = 0;
  const res = await runHook(pushPayload(dir));

  // The guard allowed it, so the hook answers the ordinary decision (`ask` here: this test's
  // decideApproval fake) rather than a program denial.
  const payload = JSON.parse(res.body);
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny', res.body);

  // ... and the grant was read AND spent on A: one read op, one consume op, both addressed to A.
  const calls = transport.ops('program.call');
  assert.deepEqual(calls.map((call) => call.args.path), [
    tlForward.MEMBER_GRANTS_PATH, tlForward.MEMBER_GRANT_CONSUME_PATH,
  ]);
  for (const call of calls) {
    assert.equal(call.machine, INST_A, 'both ops are addressed to the claim home');
    assert.equal(call.callerSessionId, TL, 'attested caller = the TL');
  }
  assert.equal(calls[1].args.body.grant_id, 'grt_standing');
  assert.equal(calls[1].args.body.result.sha, sha);
  assert.ok(calls[1].args.body.result.report_id, 'the READY report id is recorded with the spend');

  // A's row: consumed exactly once, and the sha + report are on it.
  const row = machineA.row('SELECT * FROM program_grants WHERE id = ?', 'grt_standing');
  assert.equal(row.consumed_uses, 1);
  assert.equal(row.state, 'consumed', 'a one-shot standing grant is spent by its single push');
  assert.equal(JSON.parse(row.result_json).sha, sha);
  assert.equal(machineA.row('SELECT COUNT(*) AS n FROM program_grants WHERE consumed_uses > 0').n, 1);
  // ... and B still holds no grant row at all: the read is a forward, never a copy.
  assert.equal(machineB.row('SELECT COUNT(*) AS n FROM program_grants').n, 0);
});

test('A unreachable → the push is DENIED with its own reason code (never a local fallback)', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const down = new Set();
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]), down });
  seedHome(machineA);
  seedStandingGrant(machineA);
  await adoptOnB(machineB, transport);
  const { dir } = mkRepo();
  down.add(INST_A);

  configureMemberHook(machineB, transport);
  const res = await runHook(pushPayload(dir));
  const payload = JSON.parse(res.body);
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', res.body);
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, pushGuard.HOME_UNREACHABLE_TEXT);
  assert.equal(pushGuard.REASON.GRANTS_HOME_UNREACHABLE, 'grants_home_unreachable');
  assert.equal(transport.ops('program.call').length, 1, 'the read was attempted ONCE, then refused');
});

test('a consume that fails is a DENY, and the one-shot grant is not burned twice', async () => {
  const machineA = configureHome(buildMachine({ instanceId: INST_A, dispatchInternal: (args) => programsApi.dispatchInternal(args) }));
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  seedStandingGrant(machineA, { id: 'grt_once', maxUses: 1 });
  await adoptOnB(machineB, transport);
  const { dir, sha } = mkRepo();
  await reportReadyOnHome(transport, { sha });

  // (1) the READ succeeds, the CONSUME is the op that fails: a grant must never be usable twice, so
  //     the verdict is a denial rather than an allow-with-a-lost-spend.
  const failingConsume = (request) => (String(request.args && request.args.path) === tlForward.MEMBER_GRANT_CONSUME_PATH
    ? { ok: false, error: { code: 'hub_unreachable', message: 'A went away mid-push' } }
    : sendToMachine(request, { hubBridgeBox: transport.boxFor(INST_B) }));
  configureMemberHook(machineB, transport, { peerDeps: { sendToMachine: failingConsume, selfInstanceId: () => INST_B } });
  const failed = JSON.parse((await runHook(pushPayload(dir))).body);
  assert.equal(failed.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(failed));
  assert.equal(failed.hookSpecificOutput.permissionDecisionReason, pushGuard.denyMessage(pushGuard.REASON.CONSUME_FAILED));
  assert.equal(machineA.row('SELECT state FROM program_grants WHERE id = ?', 'grt_once').state, 'active', 'nothing was spent');

  // (2) the transport is healthy again: THIS push is the one that spends the single use — the failed
  //     consume above is why the row was still there to spend.
  configureMemberHook(machineB, transport);
  const first = JSON.parse((await runHook(pushPayload(dir))).body);
  assert.notEqual(first.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(first));
  assert.equal(machineA.row('SELECT consumed_uses FROM program_grants WHERE id = ?', 'grt_once').consumed_uses, 1);

  // (3)... and the NEXT push is denied, because A's row is already consumed.
  const second = JSON.parse((await runHook(pushPayload(dir))).body);
  assert.equal(second.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(second));
  assert.match(String(second.hookSpecificOutput.permissionDecisionReason), /no_matching_owner_grant/);
  assert.equal(machineA.row('SELECT consumed_uses FROM program_grants WHERE id = ?', 'grt_once').consumed_uses, 1, 'still exactly one use');
});

test('a LOCAL (non-claim) lane is decided here, byte-for-byte — nothing goes on the wire', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  // B holds the program TOO (its own member row for TL): this lane is local, so no forward may happen.
  machineB.mutate('programCreate', { id: PROGRAM, title: 'prog-pool', emCtmSessionId: EM, createdAt: new Date(AT_MS).toISOString() });
  machineB.mutate('programMemberUpsert', { ctmSessionId: TL, programId: PROGRAM, role: 'tl', ticketId: TICKET, joinedAt: new Date(AT_MS).toISOString() });
  machineB.mutate('programLaneCreate', {
    ticketId: TICKET, programId: PROGRAM, slug: 'lane-x', title: 'lane-x', laneClass: 'implementation',
    whySession: 'repo_home', repoRoot: '/repo/b', ctmSessionId: TL, machineId: INST_B, createdAt: new Date(AT_MS).toISOString(),
  });
  const { dir, sha } = mkRepo();
  machineB.sql(`INSERT INTO program_grants
      (id, program_id, grantee_session_id, requested_by, action, target_json, quote, state, attestation_json,
       expires_at, max_uses, consumed_uses, result_json, created_at, updated_at)
      VALUES ('grt_local', ?, ?, ?, 'git_push', ?, 'go', 'active', '{}', '2099-01-01T00:00:00.000Z', 1, 0, NULL, ?, ?)`,
  PROGRAM, TL, EM, JSON.stringify({ remote_url: REMOTE_URL, ref: 'refs/heads/main', sha }), new Date(AT_MS).toISOString(), new Date(AT_MS).toISOString());

  configureMemberHook(machineB, transport);
  const res = JSON.parse((await runHook(pushPayload(dir))).body);
  assert.notEqual(res.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(res));
  assert.equal(transport.calls.length, 0, 'a local lane never puts a program.call on the wire');

  // ... and with no matching local grant it is the SAME denial text a pre-change CTM gave.
  machineB.sql("UPDATE program_grants SET state = 'revoked' WHERE id = 'grt_local'");
  const denied = JSON.parse((await runHook(pushPayload(dir))).body);
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(denied.hookSpecificOutput.permissionDecisionReason, pushGuard.denyMessage(pushGuard.REASON.NO_MATCHING_GRANT));
  assert.equal(transport.calls.length, 0);
});

// --- the two watch rows ----------------------------------------------------------------

/** The watch routes AS lib/api/session-asks.js#register wires them — captured without requiring
 *  lib/api-router (a `tests/` file must not: tools/classify-test-tier.js reads that require as an
 *  integration signal), exactly as tests/program-membership.test.js does for its own table. The stub
 *  is installed BEFORE the module is (re)loaded, so the fresh copy binds it. */
function captureWatchRoutes(configureDeps) {
  const Module = require('node:module');
  const routerPath = require.resolve('../lib/api-router');
  const asksPath = require.resolve('../lib/api/session-asks');
  const savedRouter = require.cache[routerPath];
  const savedAsks = require.cache[asksPath];
  const captured = [];
  const stub = new Module(routerPath, null);
  stub.filename = routerPath;
  stub.loaded = true;
  stub.exports = { registerApiRoutes: (group, routes) => { for (const route of routes) captured.push({ group, ...route }); } };
  require.cache[routerPath] = stub;
  delete require.cache[asksPath];
  try {
    const fresh = require('../lib/api/session-asks');
    fresh.configure(configureDeps);
    fresh.register();
  } finally {
    if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
    if (savedAsks) require.cache[asksPath] = savedAsks; else delete require.cache[asksPath];
  }
  // A path row and a regex row: match the escaped form too (`\/api\/programs\/mine\/watches\/…`).
  return captured.filter((route) => /programs[\\/]+mine[\\/]+watches/.test(String(route.path || (route.regex && route.regex.source) || '')));
}

function deleteReq() {
  const req = Readable.from([]);
  req.method = 'DELETE';
  req.headers = { 'x-ctm-session-id': TL };
  return req;
}

test('a claim-backed caller\'s watch POST/DELETE are forwarded to A, and B writes nothing', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B });
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await adoptOnB(machineB, transport);

  const routes = captureWatchRoutes({
    dbModule: { dbFor: () => machineB.db, getDomainDb: () => machineB.db, programStoreMutate: (op, args) => machineB.mutate(op, args) },
    peerDeps: {
      sendToMachine: (request) => sendToMachine(request, { hubBridgeBox: transport.boxFor(INST_B) }),
      selfInstanceId: () => INST_B,
    },
  });
  assert.equal(routes.length, 2, 'both watch rows are registered, wrapped');

  const posted = responseRecorder();
  await routes.find((route) => route.method === 'POST').handler(
    jsonReq({ session: '11111111-2222-3333-4444-555555555555' }, TL), posted, new URL('http://ctm.test/api/programs/mine/watches'),
  );
  assert.equal(posted.status, 200, JSON.stringify(posted.payload));
  assert.equal(posted.payload.from, INST_A, 'the answer is A\'s');

  const removed = responseRecorder();
  await routes.find((route) => route.method === 'DELETE').handler(
    deleteReq(), removed, new URL('http://ctm.test/api/programs/mine/watches/11111111-2222-3333-4444-555555555555'),
  );
  assert.equal(removed.status, 200, JSON.stringify(removed.payload));

  const calls = transport.ops('program.call');
  assert.equal(calls.length, 2, 'one op each');
  assert.deepEqual(calls.map((call) => [call.args.method, call.args.path]), [
    ['POST', '/api/programs/mine/watches'],
    ['DELETE', '/api/programs/mine/watches/11111111-2222-3333-4444-555555555555'],
  ]);
  for (const call of calls) {
    assert.equal(call.machine, INST_A, 'addressed to the claim home');
    assert.equal(call.callerSessionId, TL);
  }
  // Nothing was written where no program holds it.
  assert.equal(machineB.row('SELECT COUNT(*) AS n FROM program_watches').n, 0);
});

test('the HOME runs the real watch door for a forwarded call — the row lands on A', async () => {
  const machineA = configureHome(buildMachine({ instanceId: INST_A, dispatchInternal: (args) => programsApi.dispatchInternal(args) }));
  const machineB = buildMachine({ instanceId: INST_B });
  const watchTarget = '11111111-2222-3333-4444-555555555555';
  const watchUrl = `https://box.example.com/#session=${watchTarget}`;
  // A's OWN program world: EM is the program's EM (the only session that may watch), and the owner's
  // words naming the target are the consent the door reads.
  seedHome(machineA);
  machineA.mutate('programMemberUpsert', { ctmSessionId: EM, programId: PROGRAM, role: 'em', ticketId: null, joinedAt: new Date(AT_MS).toISOString() });
  const facts = { [EM]: { title: 'prog-pool' }, [watchTarget]: { title: 'wt-example-1' } };
  sessionAsksApi.configure({
    dbModule: { dbFor: () => machineA.db, getDomainDb: () => machineA.db, programStoreMutate: (op, args) => machineA.mutate(op, args) },
    sessions: {
      exists: (id) => Object.prototype.hasOwnProperty.call(facts, String(id)),
      title: (id) => (facts[String(id)] || {}).title || `${id}-title`,
      byTitle: (title) => Object.entries(facts).filter(([, entry]) => entry.title === title)
        .map(([id, entry]) => ({ ctmSessionId: id, title: entry.title })),
      isRemote: () => false,
      isWorker: () => false,
      idleSince: null,
    },
    now: () => AT_MS,
    ownerEvidence: () => ({
      transcriptRows: [{ text: `watch this one ${watchUrl} for me`, provenance: 'human', row_ref: 'r1', at: new Date(AT_MS - 1000).toISOString() }],
      programmaticSubmissions: [],
      readyTargets: [],
    }),
  });
  // The REAL registration, into the real router (this file never requires lib/api-router itself).
  sessionAsksApi.register();

  const answer = await programsApi.dispatchInternal({
    method: 'POST',
    path: '/api/programs/mine/watches',
    query: {},
    body: { session: watchUrl },
    callerSessionId: EM,
    viaMachine: INST_B,
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.payload));
  assert.deepEqual(answer.payload, { ok: true, ctm_session_id: watchTarget, title: 'wt-example-1' });
  assert.equal(machineA.row('SELECT COUNT(*) AS n FROM program_watches').n, 1, 'the watch row is A\'s');
  assert.equal(machineA.row('SELECT ctm_session_id FROM program_watches').ctm_session_id, watchTarget);
  assert.equal(machineB.row('SELECT COUNT(*) AS n FROM program_watches').n, 0);

  // The bearer rule is untouched for a REAL socket caller: the same request without the forwarded
  // marker (nothing else changed) is still refused 401.
  const res = responseRecorder();
  const plain = jsonReq({ session: watchUrl });
  await sessionAsksApi._handlers().handlePostWatch(plain, res);
  assert.equal(res.status, 401, JSON.stringify(res.payload));
  assert.equal(res.payload.error, 'caller_unauthenticated');
});
