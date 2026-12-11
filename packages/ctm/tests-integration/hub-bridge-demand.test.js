'use strict';

// The ON-DEMAND tool path, end to end, over REAL HTTP.
//
//   box  --POST /api/hub-bridge/demand (real router + real auth context + real handler)--> hub
//   hub  --the EXISTING dispatcher (lib/hub-bridge.js handleRequest, real op registry)--> reply
//
// What is faked is STATE only: the pool, the cached `machines` rows, the population assignment and
// the session-owner resolver. The receiving half is the real registered endpoint reached through the
// real api-router, the sender half is the real lib/hub-bridge-demand.js, and the dispatch is the real
// lib/hub-bridge.js dispatcher — so ownership, the access decision (grants/trust), the in-flight
// bound and the audit row are the SAME code the WebSocket lane runs.
//
// Asserted here: a cold creator (zero WS links) costs exactly ONE directory lookup + ONE manifest GET
// + ONE POST; a missing creator is never replaced by another machine; a bad caller costs exactly ONE
// catalog refresh and never runs the op; a missing/disabled/unknown source is refused without any
// grant; the frame's actor/owner/trust/url fields and `relay.*` are refused before dispatch; the
// request/argument caps hold; a lost reply is `outcome_unknown` and is never replayed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { dispatchApi } = require('../lib/api-router');
const demandApi = require('../lib/api/hub-bridge-demand');
const demand = require('../lib/hub-bridge-demand');
const machineRef = require('../lib/machine-ref');
const box = require('../lib/hub-bridge-box');
const bridge = require('../lib/hub-bridge');
const directory = require('../lib/population-directory');
const { assignmentDigest } = require('../lib/population-contract');

const BOX_ID = 'box-1';
const HUB_ID = 'hub-1';
const PRIMARY_ID = 'root-primary';
const STANDBY_ID = 'root-standby';
const OTHER_ID = 'machine-other';
const POOL_ID = 'pool-1';
const CURRENT_TOKEN = 'pool-secret-current';
const ASSIGNMENT = Object.freeze({
  poolId: POOL_ID,
  authorityId: 'owner-1',
  revision: 3,
  coordinatorIds: [PRIMARY_ID, STANDBY_ID],
});
const PRIMARY_BASE = 'http://primary.invalid';

let tmpDir = '';
let savedDataDir;
let savedBridgeFlag;

// ---- the fake state the real modules read -------------------------------------------------------

let members = new Set();
let rows = [];
let directoryCalls = [];
let directoryAnswer = null; // (id) => {ok:true, member} | {ok:false, code}
let currentSecret = CURRENT_TOKEN; // rotated by the "secret rotated mid-request" case
let assignment = { ...ASSIGNMENT }; // replaced by the "assignment changed mid-request" case
let sessionOwners = {};
let decideCalls = [];
let decide = () => ({ allow: true, via: 'grant' });
let auditRows = [];
let refreshes = [];
let opRuns = 0;

function assignmentView() {
  return { configured: true, revision: assignment.revision, assignment: { ...assignment, coordinatorIds: [...assignment.coordinatorIds] } };
}

function makePool() {
  return {
    poolId: () => POOL_ID,
    isMember: (id) => members.has(String(id)),
    isCurrent: (token) => token === currentSecret,
    addMember: async (id) => {
      members.add(String(id));
    },
    bumpRoster: async () => ({ revision: 1, updatedAt: 1, by: BOX_ID }),
    rosterVersion: () => ({ revision: 1, updatedAt: 1, by: BOX_ID }),
  };
}

function makeDb() {
  return {
    listMachineRows: () => rows,
    upsertMachineRow: async (row) => {
      const index = rows.findIndex((candidate) => String(candidate.instanceId) === String(row.instanceId));
      const next = { ...row, enabled: 1 };
      if (index >= 0) rows[index] = next;
      else rows.push(next);
    },
  };
}

function rowFor(id, url, extra = {}) {
  return { instanceId: id, displayName: id, enabled: 1, url, urls: url ? [url] : [], ...extra };
}

let pool = null;
let db = null;

// ---- the real HTTP listener (the "hub" machine) -------------------------------------------------

let server = null;
let base = '';
let currentAuth = null;
let manifestInstanceId = HUB_ID;
let manifestStatus = 200;
let manifestGate = null; // () => Promise — an explicit causal barrier, never a sleep
let manifestEntered = null; // () => void — signalled the moment the probe is being served
let loseReply = false;
const serverCalls = [];

async function handler(req, res) {
  const url = new URL(req.url, base);
  serverCalls.push({ method: req.method, pathname: url.pathname, search: url.search });
  if (url.pathname === demand.MANIFEST_PATH) {
    // The identity probe always answers (the lost-reply case below is the POST's, not the probe's).
    if (manifestEntered) manifestEntered();
    if (manifestGate) await manifestGate();
    const body = JSON.stringify({ instanceId: manifestInstanceId, executionHost: { displayName: 'Hub' } });
    res.writeHead(manifestStatus, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  if (loseReply) {
    // The op runs, then the client never learns the outcome — the "possibly executed" case.
    res.writeHead = () => {
      req.socket.destroy();
    };
    res.end = () => {};
  }
  req.ctmAuth = currentAuth;
  const handled = await dispatchApi(req, res, url);
  if (!handled && !res.writableEnded) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  }
}

/** The directory transport: exactly ONE exact-member read, recorded so a full-roster read is visible. */
async function directoryFetch(url, options = {}) {
  directoryCalls.push({ url: String(url), headers: options.headers || {} });
  const id = new URL(String(url)).searchParams.get('instanceId');
  const answer = directoryAnswer ? directoryAnswer(id) : { ok: true, member: { instanceId: id, displayName: HUB_ID, urls: [base] } };
  if (!answer.ok) {
    return new Response(JSON.stringify({ members: [] }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  }
  // A REAL Response: lib/population-directory.js's bounded reader streams `res.body.getReader()`, so a
  // json-only stub would hide a regression the production transport cannot have.
  return new Response(JSON.stringify({ members: [answer.member] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function postDemand(frame, { auth, token = CURRENT_TOKEN, headers = {}, targetHeader = HUB_ID } = {}) {
  currentAuth = auth === undefined ? { authenticated: true, peerInstanceId: BOX_ID, scopes: new Set(['peer-control', 'sync']) } : auth;
  const res = await fetch(`${base}${demand.DEMAND_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      [demand.ASSIGNMENT_HEADER]: assignmentDigest(ASSIGNMENT),
      ...(targetHeader === null ? {} : { [demand.TARGET_HEADER]: targetHeader }),
      ...headers,
    },
    body: JSON.stringify(frame),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function frame(overrides = {}) {
  return {
    v: 1,
    rid: 'rid-1',
    callerSessionId: 'sess-1',
    op: 'exec',
    args: { command: 'hostname' },
    targetInstanceId: HUB_ID,
    ...overrides,
  };
}

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-demand-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  savedBridgeFlag = process.env.CTM_HUB_BRIDGE;
  process.env.CTM_DATA_DIR = tmpDir;
  process.env.CTM_HUB_BRIDGE = '1';
  server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      /* REPORT via the test's own assertions: a handler fault is a failed expectation, not a crash */
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  demandApi.register();
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  if (savedBridgeFlag === undefined) delete process.env.CTM_HUB_BRIDGE;
  else process.env.CTM_HUB_BRIDGE = savedBridgeFlag;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  bridge._resetForTests();
  directory._resetForTests();
  demandApi._resetForTests();
  demand._resetForTests();
  box._resetForTests();
});

test.beforeEach(() => {
  members = new Set([BOX_ID, HUB_ID, PRIMARY_ID, STANDBY_ID]);
  rows = [
    rowFor(PRIMARY_ID, PRIMARY_BASE),
    rowFor(STANDBY_ID, 'http://standby.invalid'),
    // The CALLER's own row: the box is a verified, enabled pool member, but the hub it addresses is
    // NOT cached here — that is exactly the cold case this file is about.
    rowFor(BOX_ID, 'http://box.invalid'),
  ];
  directoryCalls = [];
  directoryAnswer = null;
  currentSecret = CURRENT_TOKEN;
  assignment = { ...ASSIGNMENT };
  sessionOwners = { 'sess-1': BOX_ID };
  decideCalls = [];
  decide = () => ({ allow: true, via: 'grant' });
  auditRows = [];
  refreshes = [];
  opRuns = 0;
  currentAuth = { authenticated: true, peerInstanceId: BOX_ID, scopes: new Set(['peer-control', 'sync']) };
  manifestInstanceId = HUB_ID;
  manifestStatus = 200;
  manifestGate = null;
  manifestEntered = null;
  loseReply = false;
  serverCalls.length = 0;

  pool = makePool();
  db = makeDb();
  directory.configure({
    configuration: assignmentView,
    selfInstanceId: () => BOX_ID,
    listRows: () => rows,
    isPoolMember: (id) => members.has(String(id)),
    fetchImpl: directoryFetch,
  });
  demandApi.configure({
    db,
    pool,
    directory,
    configuration: assignmentView,
    selfInstanceId: () => HUB_ID,
    peerHeadersFor: () => ({ Authorization: `Bearer ${CURRENT_TOKEN}`, 'X-CTM-Sync-Peer': BOX_ID }),
  });
  // The sender's own knobs (its identity differs from the receiver's in this single process).
  demand.configure({
    db,
    pool,
    directory,
    configuration: assignmentView,
    peerHeadersFor: () => ({ Authorization: `Bearer ${CURRENT_TOKEN}`, 'X-CTM-Sync-Peer': BOX_ID }),
    selfInstanceId: () => BOX_ID,
    fetchImpl: (url, options) => fetch(url, options),
    randomUUID: () => 'rid-demand-1',
    noteRegistryChanged: () => {},
  });
  // The box's own seams resolve through the SAME helper, so the explicit-cold cases below run the
  // real name resolution and the real sender against the real registered receiver.
  box.configure({
    demand: (request) => demand.call(request),
    resolveDemandTarget: (name) => demand.resolveNamedTarget(name),
    dataDir: tmpDir,
    // The box canonicalizes `machine` BEFORE the lane choice, over this test's name space —
    // its registry rows, plus the member ids the pool lists (an uncached member id stays an id).
    canonicalTarget: (wanted) => machineRef.canonicalTarget(wanted, {
      rows: () => rows,
      hubs: () => [],
      self: () => ({ instanceId: BOX_ID, displayName: 'Box' }),
      coordinatorId: () => '',
      excludeLabels: () => [],
      known: (id) => members.has(String(id)),
    }),
  });
  bridge._resetForTests();
  bridge.registerOp('exec', {
    tier: 'exec',
    run: async () => {
      opRuns += 1;
      return { stdout: 'box-1\n' };
    },
  });
  bridge.configure({
    selfIdentity: () => ({ instanceId: HUB_ID, displayName: 'Hub' }),
    getMirrorSessionMachine: (sessionId) => (sessionOwners[sessionId] ? { machineInstanceId: sessionOwners[sessionId] } : null),
    decide: (request) => {
      decideCalls.push(request);
      return decide(request);
    },
    audit: (entry) => auditRows.push(entry),
    refreshMachineCatalog: async (machineInstanceId) => {
      refreshes.push(machineInstanceId);
      return { ok: true };
    },
  });
});

// ------------------------------------------------------------------------------------------------
// The cold positive — zero WS links, ONE directory lookup, ONE manifest GET, ONE
// POST, and the op runs on the EXACT pinned target through the EXISTING dispatcher.
// ------------------------------------------------------------------------------------------------

test('a cold creator record costs ONE exact lookup + ONE identity probe + ONE POST, and runs exec', async () => {
  const result = await demand.call({
    callerSessionId: 'sess-1',
    op: 'exec',
    args: { command: 'hostname' },
    targetInstanceId: HUB_ID,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.result, { stdout: 'box-1\n' });

  // ONE exact directory read, no page/roster sweep, on the PINNED primary base with the peer headers.
  assert.equal(directoryCalls.length, 1, 'exactly one directory lookup');
  const lookup = new URL(directoryCalls[0].url);
  assert.equal(lookup.origin + lookup.pathname, `${PRIMARY_BASE}${directory.DIRECTORY_PATH}`);
  assert.equal(lookup.searchParams.get('instanceId'), HUB_ID, 'the lookup names the EXACT target id');
  assert.equal(lookup.search, `?instanceId=${HUB_ID}`, 'no limit/after — never a full roster read');
  assert.equal(directoryCalls[0].headers.Authorization, `Bearer ${CURRENT_TOKEN}`);

  // ONE identity probe, then ONE POST — nothing else, and no second machine is ever contacted.
  assert.deepEqual(serverCalls.map((call) => call.pathname), [demand.MANIFEST_PATH, demand.DEMAND_PATH]);
  assert.equal(refreshes.length, 0, 'the caller session is owned from the start: no refresh was needed');
  assert.equal(opRuns, 1, 'the op ran exactly once');
  assert.equal(decideCalls.length, 1, 'the access decision ran exactly once');
  assert.equal(decideCalls[0].machineId, BOX_ID, 'the decision names the AUTHENTICATED source machine');
  assert.equal(decideCalls[0].tier, 'exec');
  assert.equal(decideCalls[0].callerSessionId, 'sess-1');
  assert.equal(auditRows.length, 1, 'exactly one audit row, exactly like the local lane');
  assert.equal(auditRows[0].machineId, BOX_ID);
  assert.equal(auditRows[0].op, 'exec');
  assert.equal(auditRows[0].ok, true);
  assert.equal(auditRows[0].via, 'grant');
  assert.equal(demand.pendingCount(), 0);
});

test('the demand helper answers null when this machine is not part of a configured population', async () => {
  directory.configure({ configuration: () => ({ configured: false, assignment: null }) });
  demandApi.configure({ configuration: () => ({ configured: false, assignment: null }) });
  demand.configure({ configuration: () => ({ configured: false, assignment: null }) });
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetInstanceId: HUB_ID });
  assert.equal(result, null, 'null is the contract that keeps the existing WS refusal');
  assert.equal(directoryCalls.length, 0);
  assert.equal(serverCalls.length, 0, 'nothing was dialled');
});

test('a target the directory cannot confirm is refused and NEVER replaced by another machine', async () => {
  members.delete(HUB_ID);
  directoryAnswer = () => ({ ok: false, code: 'directory_member_unknown' });
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetInstanceId: HUB_ID });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.equal(directoryCalls.length, 1);
  assert.deepEqual(serverCalls, [], 'no manifest probe and no POST for an unconfirmed target');
  assert.equal(opRuns, 0);
});

test('a directory answer for a DIFFERENT member is a pre-POST target_mismatch', async () => {
  members.delete(HUB_ID);
  directoryAnswer = () => ({ ok: true, member: { instanceId: OTHER_ID, displayName: 'other', urls: [base] } });
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetInstanceId: HUB_ID });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'target_mismatch');
  assert.deepEqual(serverCalls, []);
});

test('a target whose manifest names another machine is a pre-POST target_mismatch', async () => {
  manifestInstanceId = OTHER_ID;
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetInstanceId: HUB_ID });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'target_mismatch');
  assert.deepEqual(serverCalls.map((call) => call.pathname), [demand.MANIFEST_PATH], 'the probe happened; the POST did not');
  assert.equal(opRuns, 0);
});

test('a lost reply is outcome_unknown and the command is NEVER replayed', async () => {
  loseReply = true;
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, targetInstanceId: HUB_ID });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'outcome_unknown');
  assert.equal(opRuns, 1, 'the command DID run — which is exactly why the outcome is unknown');
  const posts = serverCalls.filter((call) => call.pathname === demand.DEMAND_PATH);
  assert.equal(posts.length, 1, 'no automatic retry, on this or any other machine');
});

// ------------------------------------------------------------------------------------------------
// The receiving endpoint — its auth guards, its closed frame, and the dispatcher it calls.
// ------------------------------------------------------------------------------------------------

test('a bad caller session costs EXACTLY ONE catalog refresh and refuses without running the op', async () => {
  sessionOwners = {}; // this hub mirrors no session for the caller
  const result = await postDemand(frame({ callerSessionId: 'sess-unknown' }));
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.error.code, 'caller_session_not_on_machine');
  assert.deepEqual(refreshes, [BOX_ID], 'exactly one bounded refresh of THAT machine');
  assert.equal(opRuns, 0, 'a refused caller never runs anything');
  assert.equal(decideCalls.length, 0, 'the access decision is never even consulted');
  assert.deepEqual(auditRows, [], 'no audit row for a non-executed call');
});

test('a trust "never" answer is a named refusal with no execution, audited once as a refusal row', async () => {
  decide = () => ({ allow: false, code: 'hub_grant_required', pendingId: 'pending-1' });
  const result = await postDemand(frame());
  assert.equal(result.body.ok, false);
  assert.equal(result.body.error.code, 'hub_grant_required');
  assert.equal(result.body.error.tier, 'exec');
  assert.equal(result.body.error.pendingId, 'pending-1');
  assert.equal(opRuns, 0);
  // The refusal is not an execution, but it IS audited — exactly one `kind:'refusal'` row.
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].kind, 'refusal');
  assert.equal(auditRows[0].code, 'hub_grant_required');
  assert.equal(auditRows[0].tier, 'exec');
  assert.equal(auditRows[0].machineId, BOX_ID);
  assert.equal(auditRows[0].callerSessionId, 'sess-1');
});

test('only an authenticated peer-control principal with the CURRENT pool secret gets in', async () => {
  const cases = [
    ['a stale/rotated secret', () => postDemand(frame(), { token: 'pool-secret-previous' }), 'demand_secret_stale'],
    ['an unauthenticated principal', () => postDemand(frame(), { auth: { authenticated: false, peerInstanceId: BOX_ID, scopes: new Set(['peer-control']) } }), 'demand_peer_required'],
    ['an owner/read principal without peerControl', () => postDemand(frame(), { auth: { authenticated: true, peerInstanceId: BOX_ID, scopes: new Set(['read', 'admin']) } }), 'demand_peer_required'],
    ['an anonymous principal', () => postDemand(frame(), { auth: null }), 'demand_peer_required'],
  ];
  for (const [label, run, code] of cases) {
    const result = await run();
    assert.equal(result.status, 403, label);
    assert.equal(result.body.error.code, code, label);
  }
  assert.equal(opRuns, 0, 'no refusal ran the op');
  assert.equal(decideCalls.length, 0, 'no refusal consulted the access decision');
  assert.deepEqual(auditRows, []);
});

test('a body actor/owner/trust/url or hop field is refused before dispatch', async () => {
  for (const field of ['actor', 'owner', 'trust', 'url', 'hop']) {
    const result = await postDemand(frame({ [field]: { machineInstanceId: 'attacker', owner: true } }));
    assert.equal(result.status, 200, field);
    assert.equal(result.body.error.code, 'demand_field_not_allowed', field);
    assert.match(result.body.error.message, new RegExp(field));
  }
  assert.equal(opRuns, 0);
  assert.deepEqual(auditRows, []);
});

test('the frame is closed — wrong target, bad rid, relay.*, unknown op and the arg caps are refused', async () => {
  const wrongTarget = await postDemand(frame({ targetInstanceId: OTHER_ID }));
  assert.equal(wrongTarget.body.error.code, 'demand_target_mismatch');

  const badRid = await postDemand(frame({ rid: 'r'.repeat(demand.RID_MAX + 1) }));
  assert.equal(badRid.body.error.code, 'bad_request');

  const relay = await postDemand(frame({ op: 'relay.exec' }));
  assert.equal(relay.body.error.code, 'relay_op_not_allowed');

  const unknown = await postDemand(frame({ op: 'not.a.registered.op' }));
  assert.equal(unknown.body.error.code, 'op_unknown');

  const negativeDeadline = await postDemand(frame({ deadlineMs: -1 }));
  assert.equal(negativeDeadline.body.error.code, 'bad_request');

  // 256 KiB + 100 of args still fits the body cap but not the argument cap.
  const bigArgs = await postDemand(frame({ args: { blob: 'x'.repeat(256 * 1024 + 100) } }));
  assert.equal(bigArgs.body.error.code, 'args_too_large');

  const huge = await postDemand(frame({ args: { blob: 'x'.repeat(300 * 1024) } }));
  assert.equal(huge.status, 413);
  assert.equal(huge.body.error.code, 'request_too_large');

  assert.equal(opRuns, 0, 'none of the refusals ran the op');
  assert.deepEqual(auditRows, []);
});

test('a divergent assignment digest is refused before the body is even parsed into a frame', async () => {
  const result = await postDemand(frame(), { headers: { [demand.ASSIGNMENT_HEADER]: 'not-the-digest' } });
  assert.equal(result.body.error.code, 'population_assignment_mismatch');
  assert.equal(opRuns, 0);
  assert.deepEqual(auditRows, []);
});

test('an uncached SOURCE costs ONE exact lookup + the awaited metadata upsert, then dispatches', async () => {
  rows = rows.filter((row) => String(row.instanceId) !== BOX_ID); // this hub has no row for the caller
  members.delete(BOX_ID);
  directoryAnswer = () => ({ ok: true, member: { instanceId: BOX_ID, displayName: 'Box', urls: ['http://box.invalid'] } });

  const result = await postDemand(frame());
  assert.equal(result.body.ok, true, JSON.stringify(result.body));
  assert.equal(directoryCalls.length, 1, 'exactly one exact lookup of the authenticated source');
  assert.equal(new URL(directoryCalls[0].url).search, `?instanceId=${BOX_ID}`);
  assert.ok(members.has(BOX_ID), 'the awaited metadata upsert admitted the source to the pool');
  assert.ok(rows.some((row) => String(row.instanceId) === BOX_ID), 'the source row is cached');
  assert.equal(opRuns, 1);
  assert.equal(auditRows.length, 1);
});

test('an unknown source the directory cannot confirm is refused and runs nothing', async () => {
  rows = rows.filter((row) => String(row.instanceId) !== BOX_ID);
  members.delete(BOX_ID);
  directoryAnswer = () => ({ ok: false, code: 'directory_member_unknown' });
  const result = await postDemand(frame());
  assert.equal(result.body.ok, false);
  assert.equal(result.body.error.code, 'demand_source_unknown');
  assert.equal(directoryCalls.length, 1);
  assert.equal(opRuns, 0);
  assert.deepEqual(auditRows, []);
});

test('the sender opens at most MAX_IN_FLIGHT requests, and the receiver bound stays 4', async () => {
  assert.equal(demand.MAX_IN_FLIGHT, 12);
  assert.equal(bridge.MAX_IN_FLIGHT, 4, 'the target machine bound is unchanged');
  // A pre-created causal barrier (never a sleep): every manifest probe parks on this promise, so the
  // first MAX_IN_FLIGHT calls are provably still in flight when the next one is attempted.
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  manifestGate = () => gate;
  const pending = [];
  for (let index = 0; index < demand.MAX_IN_FLIGHT + 1; index += 1) {
    pending.push(demand.call({ callerSessionId: 'sess-1', op: 'exec', args: { index }, targetInstanceId: HUB_ID }));
  }
  const refused = await pending[demand.MAX_IN_FLIGHT];
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'hub_busy');
  release();
  const settled = await Promise.all(pending.slice(0, demand.MAX_IN_FLIGHT));
  // Every one of the twelve is answered with a CLOSED outcome. The receiver's own per-machine bound
  // (4) may legitimately answer `hub_busy` to whichever of them overlap, which is why this asserts the
  // shape and the named code rather than a count that depends on scheduling.
  for (const outcome of settled) {
    assert.equal(typeof outcome.ok, 'boolean', JSON.stringify(outcome));
    if (!outcome.ok) assert.equal(outcome.error.code, 'hub_busy', JSON.stringify(outcome));
  }
  assert.ok(settled.some((outcome) => outcome.ok === true), 'at least one demand call completed');
  assert.equal(demand.pendingCount(), 0, 'every in-flight slot is released');
});

test('register() is idempotent and the demand group owns exactly one route row', async () => {
  demandApi.register();
  demandApi.register();
  const { listRegisteredRoutes } = require('../lib/api-router');
  const mine = listRegisteredRoutes().filter((route) => route.group === 'hub-bridge-demand');
  assert.deepEqual(mine, [{ group: 'hub-bridge-demand', method: 'POST', kind: 'exact', spec: demand.DEMAND_PATH }]);
});

// ------------------------------------------------------------------------------------------------
// The WIRE itself: the sender's body is EXACTLY the receiver's closed
// field set — the WS-shaped `type` is stripped, and the pinned target rides the framed HEADER and is
// repeated in the body. Before this fix every real HTTP call was refused by the receiver's own
// field guard, which answers no `rid`, so a normal request degraded to `outcome_unknown`.
// ------------------------------------------------------------------------------------------------

test('wire: the HTTP body is exactly {v,rid,callerSessionId,op,args,deadlineMs,targetInstanceId} — no `type`', async () => {
  const seen = [];
  demand.configure({ fetchImpl: (url, options) => { seen.push({ url: String(url), options }); return fetch(url, options); } });
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, targetInstanceId: HUB_ID });
  assert.equal(result.ok, true, JSON.stringify(result));
  const post = seen.find((call) => call.url.endsWith(demand.DEMAND_PATH));
  const body = JSON.parse(post.options.body);
  assert.deepEqual(Object.keys(body).sort(), ['args', 'callerSessionId', 'deadlineMs', 'op', 'rid', 'targetInstanceId', 'v']);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'type'), false, 'the WS frame shape is not the wire body');
  assert.equal(body.targetInstanceId, HUB_ID, 'the pinned target is repeated in the body');
  assert.equal(post.options.headers[demand.TARGET_HEADER], HUB_ID, 'and framed in the exact header');
  assert.equal(post.options.headers[demand.ASSIGNMENT_HEADER], assignmentDigest(ASSIGNMENT), 'the digest is the header alone');
  assert.equal(body.v, demand.BRIDGE_VERSION, 'the version the reply is correlated against');
  assert.ok(body.rid, 'and the rid the reply must echo');
});

// NOTE: a PADDED header value is deliberately NOT in this table. Over real HTTP, fetch/the HTTP parser
// strip optional whitespace around a field value before the handler ever sees it (RFC 7230 OWS), so a
// padded value arrives here already normalized and legitimately equals the target — OWS is transport
// framing, never identity data. The handler's own no-trim rule is preserved by the direct
// request-stream test below, which hands it the ORIGINAL raw header value.
test('the framed target header is the ONLY identity — a wrong, missing or disagreeing one dispatches nothing', async () => {
  const cases = [
    ['a header naming another machine', () => postDemand(frame(), { targetHeader: OTHER_ID })],
    ['a missing header', () => postDemand(frame(), { targetHeader: null })],
    ['a body that disagrees with the header', () => postDemand(frame({ targetInstanceId: OTHER_ID }))],
    ['a body target with padding', () => postDemand(frame({ targetInstanceId: ` ${HUB_ID}` }))],
  ];
  for (const [label, run] of cases) {
    const result = await run();
    assert.equal(result.body.error.code, 'demand_target_mismatch', label);
  }
  assert.equal(opRuns, 0, 'ZERO dispatch');
  assert.equal(decideCalls.length, 0, 'the access decision was never consulted');
  assert.deepEqual(auditRows, []);
});

test('the RAW header value is the framed identity — no trim, no coercion (direct handler, real request stream)', async () => {
  const out = { status: 0, body: null };
  const res = { writeHead: (code) => { out.status = code; }, end: (text) => { out.body = JSON.parse(text); } };
  const req = Readable.from([Buffer.from(JSON.stringify(frame()))]);
  req.method = 'POST';
  req.headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${CURRENT_TOKEN}`,
    [demand.ASSIGNMENT_HEADER]: assignmentDigest(ASSIGNMENT),
    // The OWS a real transport would have normalized away, delivered verbatim instead.
    [demand.TARGET_HEADER]: ` ${HUB_ID}`,
  };
  req.ctmAuth = { authenticated: true, peerInstanceId: BOX_ID, scopes: new Set(['peer-control', 'sync']) };
  await demandApi.handleDemand(req, res);
  assert.equal(out.status, 200);
  assert.equal(out.body.error.code, 'demand_target_mismatch', 'the handler compares the header verbatim');
  assert.equal(opRuns, 0, 'ZERO dispatch');
  assert.equal(decideCalls.length, 0);
  assert.deepEqual(auditRows, []);
});

test('a cached row URL with userinfo, a sub-path or a non-http scheme is never dialled', async () => {
  const dialled = [];
  demand.configure({ fetchImpl: (url, options) => { dialled.push(String(url)); return fetch(url, options); } });
  for (const bad of ['http://user:secret@evil.invalid', 'http://evil.invalid/api', 'http://evil.invalid/?x=1', 'file:///etc/passwd']) {
    dialled.length = 0;
    directoryCalls.length = 0;
    serverCalls.length = 0;
    opRuns = 0;
    // Keep the verified PRIMARY/standby/source rows: the ONE exact lookup must still be able to reach the
    // pinned primary. Only the TARGET's own row carries the malformed URL, and it must never be dialled.
    rows = [...rows.filter((row) => String(row.instanceId) !== HUB_ID), rowFor(HUB_ID, bad)];
    directoryAnswer = null; // the directory answers the real member, whose base is the ONLY dial target
    const result = await demand.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetInstanceId: HUB_ID });
    assert.equal(result.ok, true, `${bad}: ${JSON.stringify(result)}`);
    assert.equal(directoryCalls.length, 1, `${bad}: exactly one exact lookup, never a roster sweep`);
    assert.equal(opRuns, 1, `${bad}: the op ran on the verified machine`);
    assert.ok(dialled.length >= 1, bad);
    assert.ok(dialled.every((url) => url.startsWith(base)), `${bad} was never dialled — no credential left this box`);
    assert.ok(!dialled.some((url) => /evil\.invalid|user:secret|^file:/.test(url)), bad);
  }
});

test('an assignment change while the manifest probe is deferred stops BEFORE the POST', async () => {
  let release = () => {};
  let entered = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const enteredGate = new Promise((resolve) => { entered = resolve; });
  manifestGate = () => gate;
  manifestEntered = () => entered();

  const pending = demand.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, targetInstanceId: HUB_ID });
  await enteredGate; // a causal barrier: the probe is provably being served
  assignment = { ...ASSIGNMENT, revision: ASSIGNMENT.revision + 1 };
  release();

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'target_changed');
  assert.deepEqual(serverCalls.map((call) => call.pathname), [demand.MANIFEST_PATH], 'the probe happened; the POST did not');
  assert.equal(opRuns, 0);
});

test('a configured target that does not answer its manifest is refused once — no alternate, no retry', async () => {
  manifestStatus = 503;
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetInstanceId: HUB_ID });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.equal(serverCalls.filter((call) => call.pathname === demand.MANIFEST_PATH).length, 1, 'exactly one probe');
  assert.equal(serverCalls.filter((call) => call.pathname === demand.DEMAND_PATH).length, 0, 'never a POST to a target that did not answer');
  assert.equal(opRuns, 0);
  assert.equal(directoryCalls.length, 1, 'and never a second machine');
});

test('a pool-secret rotation during the source attestation refuses with ZERO execution', async () => {
  rows = rows.filter((row) => String(row.instanceId) !== BOX_ID); // no cached row for the caller
  members.delete(BOX_ID);
  directoryAnswer = () => {
    currentSecret = 'pool-secret-rotated'; // rotated WHILE the attestation was in flight
    return { ok: true, member: { instanceId: BOX_ID, displayName: 'Box', urls: ['http://box.invalid'] } };
  };
  const result = await postDemand(frame());
  assert.equal(result.status, 403);
  assert.equal(result.body.error.code, 'demand_secret_stale');
  assert.equal(opRuns, 0, 'ZERO execution');
  assert.equal(decideCalls.length, 0);
  assert.deepEqual(auditRows, []);
});

// ------------------------------------------------------------------------------------------------
// The EXPLICIT cold machine: a `machine` naming no connected hub is resolved to ONE exact
// pool member and served directly — with ZERO control links, and never through a relay, another hub
// or a local run.
// ------------------------------------------------------------------------------------------------

test('explicit cold: an exact id with ZERO control links is served by ONE lookup + ONE POST to that machine', async () => {
  const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: HUB_ID });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.result, { stdout: 'box-1\n' });
  assert.equal(directoryCalls.length, 1, 'exactly ONE primary exact lookup');
  assert.equal(new URL(directoryCalls[0].url).search, `?instanceId=${HUB_ID}`, 'and it names the exact id — never a roster');
  assert.equal(opRuns, 1);
  assert.equal(box.pendingCount(), 0, 'nothing was sent on a WebSocket lane');
});

test('explicit cold: a UNIQUE cached display name resolves to its exact id, with ZERO control links', async () => {
  rows = [...rows, rowFor(HUB_ID, '', { displayName: 'Hub One' })];
  const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'hub laptop' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(directoryCalls.length, 1, 'the un-dialable cached row still costs exactly one exact lookup');
  assert.equal(new URL(directoryCalls[0].url).search, `?instanceId=${HUB_ID}`);
  assert.equal(opRuns, 1);
});

test('explicit cold: an AMBIGUOUS display name is refused with zero POST, and an uncached unknown name is machine_unknown', async () => {
  members.add('twin-a');
  members.add('twin-b');
  rows = [...rows, rowFor('twin-a', '', { displayName: 'Twin' }), rowFor('twin-b', '', { displayName: 'Twin' })];
  const ambiguous = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, machine: 'Twin' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 'machine_ambiguous', 'a shared label is refused, not guessed');
  assert.equal(directoryCalls.length, 0, 'ambiguity is decided from the cache alone');
  assert.equal(serverCalls.length, 0, 'and nothing was posted');
  assert.equal(opRuns, 0);

  const spaced = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, machine: 'Not Cached' });
  assert.equal(spaced.ok, false);
  assert.equal(spaced.error.code, 'machine_unknown', 'a name nothing here knows is never reinterpreted as an id');
  assert.match(spaced.error.message, /no pool member matches 'Not Cached'/);
  assert.equal(serverCalls.length, 0, 'no discovery path was opened for an unknown name');
});

test('explicit cold: an UNCONFIGURED box keeps the old WebSocket refusal, byte for byte', async () => {
  demand.configure({ configuration: () => ({ configured: false, assignment: null }) });
  const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, machine: HUB_ID });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.equal(result.error.message, 'no hub control link');
  assert.equal(directoryCalls.length, 0, 'no discovery path was opened for a name');
  assert.equal(serverCalls.length, 0);
});

// ------------------------------------------------------------------------------------------------
// The identity refusal names
// the EXACT failing check, so a caller can see why the on-demand lane cannot authenticate. The code
// stays `target_unavailable` in all four cases and nothing is ever dialled.
//
// `isConfigured()` runs BEFORE `_identity()` in call(), so for a case whose knob would also make the
// box look unconfigured the two reads must disagree; `firstThen` supplies exactly that (the box IS
// configured, and the ONE identity read then fails the named check).
// ------------------------------------------------------------------------------------------------

/** A dep value that answers `first` on its FIRST call and `rest` on every later one. */
function firstThen(first, rest) {
  let calls = 0;
  return () => (calls++ === 0 ? first : rest);
}

async function identityRefusal() {
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetInstanceId: HUB_ID });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'target_unavailable');
  assert.equal(directoryCalls.length, 0, 'a pre-wire refusal never dials');
  assert.equal(serverCalls.length, 0);
  assert.equal(opRuns, 0);
  return result.error.message;
}

test('no assignment digest names that check', async () => {
  demand.configure({ configuration: firstThen(assignmentView(), { configured: true, assignment: null }) });
  assert.equal(await identityRefusal(), 'population identity not ready: no assignment digest');
});

test('no own instance id names that check', async () => {
  demand.configure({ selfInstanceId: firstThen(BOX_ID, '') });
  assert.equal(await identityRefusal(), 'population identity not ready: this machine has no instance id yet');
});

test('no pool id names that check', async () => {
  demand.configure({ pool: { ...pool, poolId: firstThen(POOL_ID, '') } });
  assert.equal(await identityRefusal(), 'population identity not ready: no pool id');
});

test('a target whose credential is not current names the member and the remedy', async () => {
  demand.configure({ peerHeadersFor: () => ({ Authorization: 'Bearer not-the-current-secret' }) });
  // The credential text appears only for a REAL pool member (HUB_ID is one) — it names the
  // remedy, never a bare "not in the registry".
  assert.equal(
    await identityRefusal(),
    `no current pool secret for member '${HUB_ID}' on this machine (pool ${POOL_ID}); re-pair it or pull the rotation`,
  );
});

test('resolveNamedTarget accepts an uncached strict id only when the pool lists it', async () => {
  // A REAL member whose row has not arrived is still an id (keeps demand step 3 for members).
  assert.deepEqual(demand.resolveNamedTarget(HUB_ID), { ok: true, targetInstanceId: HUB_ID });
  // A strict string the pool does NOT list is refused as a name, never reinterpreted as an id.
  assert.deepEqual(demand.resolveNamedTarget('ghost-1'), { ok: false, code: 'machine_unknown' });
  // A cached display name still resolves to its exact id.
  rows = [...rows, rowFor('cached-1', '', { displayName: 'Cached One' })];
  members.add('cached-1');
  assert.deepEqual(demand.resolveNamedTarget('Cached One'), { ok: true, targetInstanceId: 'cached-1' });
});
