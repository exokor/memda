'use strict';

// tests-integration/population-readthrough.test.js — the CTM half of the narrow shared-memory-home read-through, end to end over REAL HTTP.
//
//   Memda (member) --POST /api/population/read--> member CTM --GET manifest + ONE POST--> primary
//                                                              CTM --POST /api/memda/mcp/
//                                                                     population-read--> local Memda
//
// The member half is the REAL registered route (`api-router` + lib/api/population-read.js + the
// REAL lib/population-readthrough.js singleton). The two remote ends are REAL HTTP listeners on
// leased ports: the primary CTM runs the same real helper (its own instance, so the member's
// composition is never disturbed), and the co-located Memda is an isolated storage endpoint that
// answers the exact `{v, operation, payload}` contract over the REAL lib/memda-client.js transport.
// Only STATE is faked (pool, cached rows, assignment, hub role, responsibility row) — never the code
// under test.
//
// Pinned here: a local leaf on a non-primary gets the raw memory/context from the ONE exact primary
// (one manifest GET, one POST, no other root queried); the forwarded envelope keeps the caller's
// digest, target and payload bytes; a peer on a leaf is refused rather than proxied; wrong
// digest/target/role/home/unknown source/forbidden inner op/actor field are refused BEFORE any body
// or Memda dispatch; the result cap, the caller abort and the disconnect settle NAMED with capacity
// released; an assignment change between the identity probe and the POST stops the request; and
// `auth.isLoopback` is never trusted. No sleeps, no real-performance verdicts and no local SQL.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable } = require('node:stream');

const { dispatchApi } = require('../lib/api-router');
const populationApi = require('../lib/api/population');
const populationReadApi = require('../lib/api/population-read');
const readthrough = require('../lib/population-readthrough');
const populationOps = require('../lib/hub-bridge-population-ops');
const memdaClient = require('../lib/memda-client');
const { assignmentDigest } = require('../lib/population-contract');

const PRIMARY_ID = 'hub-primary';
const MEMBER_ID = 'hub-member';
const STANDBY_ID = 'hub-standby';
const OTHER_ID = 'hub-other';
const POOL_ID = 'pool-abcdefghijkl';
const CURRENT_TOKEN = 'ctmpool1_poolsecret.current';
const MEMDA_TOKEN = 'memda-local-token';
const MEMORY_ID = 'mem example 1';

const ASSIGNMENT = Object.freeze({
  poolId: POOL_ID,
  authorityId: 'owner-1',
  revision: 3,
  coordinatorIds: [PRIMARY_ID, STANDBY_ID],
});

function assignmentView(self, overrides = {}) {
  return {
    configured: true,
    revision: overrides.revision || ASSIGNMENT.revision,
    assignment: overrides.assignment || { ...ASSIGNMENT, coordinatorIds: [...ASSIGNMENT.coordinatorIds] },
    self,
  };
}

function makePool(members = []) {
  const set = new Set(members);
  return {
    poolId: () => POOL_ID,
    isMember: (id) => set.has(String(id)),
    isCurrent: (token) => token === CURRENT_TOKEN,
  };
}

function rowFor(id, urls, extra = {}) {
  return { instanceId: id, displayName: id, enabled: 1, url: urls[0] || '', urls: [...urls], ...extra };
}

// ---- the two REAL remote ends -------------------------------------------------------------------

let primaryServer = null;
let primaryBase = '';
let memdaServer = null;
let memdaPort = 0;
let memdaCalls = [];
let memdaAnswer = null; // (body) => { status, body } | { status, raw }
let manifestAnswer = null; // () => { status, body } | { status, raw }
let manifestGate = null; // () => Promise — an explicit causal barrier, never a sleep
let manifestStarted = null; // Promise the REAL server resolves once the probe is in its handler
let resolveManifestStarted = null; // its resolver (null between tests)
let primaryCalls = [];
let primaryAuth = null;
let primaryInstance = null;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function readIncoming(req, limitBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) return { ok: false };
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return { ok: true, body: {} };
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ok: true, body: parsed } : { ok: false };
  } catch {
    return { ok: false };
  }
}

async function primaryHandler(req, res) {
  const url = new URL(req.url, primaryBase);
  primaryCalls.push({ method: req.method, pathname: url.pathname });
  if (url.pathname === readthrough.MANIFEST_PATH) {
    // The probe has ARRIVED: this is the causal signal a test waits on, resolved by the actual
    // handler, before it decides what the in-flight request should see.
    if (resolveManifestStarted) resolveManifestStarted();
    if (manifestGate) await manifestGate();
    const answer = manifestAnswer ? manifestAnswer() : { status: 200, body: { instanceId: PRIMARY_ID } };
    if (typeof answer.raw === 'string') {
      res.writeHead(answer.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(answer.raw) });
      res.end(answer.raw);
      return;
    }
    sendJson(res, answer.status, answer.body);
    return;
  }
  if (url.pathname !== readthrough.READ_PATH) {
    sendJson(res, 404, { ok: false, code: 'not_found' });
    return;
  }
  // The receiving CTM: the auth wall resolves the peer identity, then the SAME real helper runs. The
  // primary is its own instance, so this process never shares a composition with the member route.
  req.ctmAuth = primaryAuth;
  const read = await readIncoming(req, readthrough.REQUEST_MAX_BYTES);
  if (!read.ok) {
    sendJson(res, 400, { ok: false, code: 'population_read_request_invalid', partial: true });
    return;
  }
  const outcome = await primaryInstance.handleRead(req, read.body, {});
  sendJson(res, outcome.status, outcome.body);
}

async function memdaHandler(req, res) {
  const read = await readIncoming(req, readthrough.REQUEST_MAX_BYTES);
  memdaCalls.push({
    method: req.method,
    url: req.url,
    authorization: String(req.headers.authorization || ''),
    body: read.body,
  });
  const answer = memdaAnswer
    ? memdaAnswer(read.body)
    : { status: 200, body: { ok: true, operation: read.body && read.body.operation, result: { results: [], source: { ok: true } } } };
  if (typeof answer.raw === 'string') {
    res.writeHead(answer.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(answer.raw) });
    res.end(answer.raw);
    return;
  }
  sendJson(res, answer.status, answer.body);
}

// ---- the member CTM under test ------------------------------------------------------------------

let memberView = null;
let memberRows = [];
let memberPool = null;
let peerHeaders = null;

function configureMember() {
  readthrough.configure({
    config: () => memberView,
    identity: () => MEMBER_ID,
    pool: () => memberPool,
    machineRegistry: { listMachines: () => memberRows },
    peerHeadersFor: () => peerHeaders,
    fetch: (url, options) => fetch(url, options),
  });
}

/** The primary CTM: its own helper instance, wired to the isolated Memda endpoint. */
function configurePrimary({ role = { configured: true, enabled: true, state: 'ready' }, home = PRIMARY_ID } = {}) {
  primaryInstance = readthrough.createPopulationReadthrough({
    config: () => assignmentView(PRIMARY_ID),
    identity: () => PRIMARY_ID,
    pool: () => memberPool,
    machineRegistry: { listMachines: () => memberRows },
    role: () => role,
    responsibilities: () => ({
      'memory-home': home ? { name: 'memory-home', assigneeInstanceId: home, revision: 1, updatedAt: 1 } : null,
      'fleet-updates': null,
    }),
    memda: { requestJson: (pathname, options) => memdaClient.requestJson(pathname, { ...options, port: memdaPort, token: MEMDA_TOKEN }) },
  });
}

function localAuth(auth = {}) {
  return { authenticated: true, isLoopback: true, source: 'device', scopes: new Set(['read']), ...auth };
}

function peerAuth(auth = {}) {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'machine-pool',
    peerInstanceId: PRIMARY_ID,
    scopes: new Set(['sync', 'peer-control']),
    ...auth,
  };
}

function fakeReq({ body, auth, headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  const chunk = Buffer.from(JSON.stringify(body === undefined ? {} : body));
  const req = Readable.from([chunk]);
  req.method = 'POST';
  req.complete = true;
  req.headers = { host: '127.0.0.1:3456', ...headers };
  req.socket = { remoteAddress };
  req.ctmAuth = auth;
  return req;
}

function fakeRes() {
  const res = {};
  res.status = 0;
  res.raw = '';
  res.done = new Promise((resolve) => {
    res.writeHead = (status) => {
      res.status = status;
    };
    res.end = (chunk) => {
      res.raw = chunk === undefined ? '' : String(chunk);
      resolve();
    };
  });
  res.json = () => JSON.parse(res.raw || 'null');
  return res;
}

/** One REAL route invocation through the registered api-router (the member CTM's own surface). */
async function callRoute(body, auth, options = {}) {
  const req = fakeReq({ body, auth, ...options });
  const res = fakeRes();
  const handled = await dispatchApi(req, res, new URL(`http://127.0.0.1:3456${readthrough.READ_PATH}`));
  await res.done;
  return { handled, status: res.status, body: res.json() };
}

function envelope(overrides = {}) {
  return {
    v: 1,
    operation: 'memory.search',
    payload: { query: 'Example launch plan', limit: 5 },
    assignmentDigest: assignmentDigest(ASSIGNMENT),
    targetInstanceId: PRIMARY_ID,
    ...overrides,
  };
}

function readPosts() {
  return primaryCalls.filter((call) => call.pathname === readthrough.READ_PATH);
}

/**
 * An explicit causal barrier: the promise the REAL primary server resolves from inside its manifest
 * handler, so `await started` means the identity probe has been received by the actual listener. No
 * sleep, no microtask-turn count and no polling — a claim about real TCP needs a real signal.
 */
function armManifestStarted() {
  manifestStarted = new Promise((resolve) => {
    resolveManifestStarted = resolve;
  });
  return manifestStarted;
}

before(async () => {
  primaryServer = http.createServer((req, res) => {
    res.on('error', () => {}); // a caller that went away mid-probe is an expected teardown, not a fault
    primaryHandler(req, res).catch(() => {
      /* a handler fault surfaces through the test's own assertions, never as an unhandled rejection */
    });
  });
  await new Promise((resolve) => primaryServer.listen(0, '127.0.0.1', resolve));
  primaryBase = `http://127.0.0.1:${primaryServer.address().port}`;

  memdaServer = http.createServer((req, res) => {
    res.on('error', () => {});
    memdaHandler(req, res).catch(() => {});
  });
  await new Promise((resolve) => memdaServer.listen(0, '127.0.0.1', resolve));
  memdaPort = memdaServer.address().port;

  // The member route is registered exactly once for the whole file.
  populationApi.register();
});

after(async () => {
  await new Promise((resolve) => primaryServer.close(resolve));
  await new Promise((resolve) => memdaServer.close(resolve));
  readthrough._resetForTests();
  populationApi._resetForTests();
});

beforeEach(() => {
  readthrough._resetForTests();
  memberRows = [
    rowFor(PRIMARY_ID, [primaryBase]),
    rowFor(STANDBY_ID, ['http://standby.invalid']),
    rowFor(MEMBER_ID, ['http://member.invalid']),
    rowFor(OTHER_ID, ['http://other.invalid'], { enabled: 0 }),
  ];
  memberPool = makePool([PRIMARY_ID, MEMBER_ID, STANDBY_ID, OTHER_ID]);
  peerHeaders = { Authorization: `Bearer ${CURRENT_TOKEN}`, 'X-CTM-Sync-Peer': MEMBER_ID };
  memberView = assignmentView(MEMBER_ID);
  memdaCalls = [];
  memdaAnswer = null;
  manifestAnswer = null;
  manifestGate = null;
  manifestStarted = null;
  resolveManifestStarted = null;
  primaryCalls = [];
  primaryAuth = peerAuth({ peerInstanceId: MEMBER_ID });
  configureMember();
  configurePrimary();
});

// ------------------------------------------------------------------------------------------------
// the local leaf reads from the ONE exact primary.
// ------------------------------------------------------------------------------------------------

test('a local leaf forwards to the EXACT primary: ONE manifest GET + ONE POST, raw result preserved', async () => {
  const memory = {
    results: [{ id: MEMORY_ID, content: 'Example launch plan with Alice Example' }],
    source: { ok: true, source: 'memda-memory' },
    vector_search_used: true,
  };
  memdaAnswer = (body) => ({ status: 200, body: { ok: true, operation: body.operation, result: memory, assignmentDigest: null, servedBy: 'home' } });

  const result = await callRoute(envelope(), localAuth());
  assert.equal(result.handled, true, 'the real route handled it');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  // The RAW home result is unchanged, and the provenance names the ACTUAL primary.
  assert.deepEqual(result.body.result, memory);
  assert.equal(result.body.assignmentDigest, assignmentDigest(ASSIGNMENT));
  assert.deepEqual(result.body.provenance, { source: 'population-primary', instanceId: PRIMARY_ID, coverage: 'shared-storage' });

  // ONE identity probe + ONE POST on the pinned primary only: no other root and no second attempt.
  assert.equal(primaryCalls.filter((call) => call.pathname === readthrough.MANIFEST_PATH).length, 1, 'exactly one identity probe');
  assert.equal(readPosts().length, 1, 'exactly one read POST');
  assert.equal(primaryCalls.filter((call) => String(call.pathname).includes('standby')).length, 0, 'the standby is never dialled');

  // The co-located Memda is reached through the REAL transport, with the local token and the EXACT
  // `{v, operation, payload}` body — no digest, no target, no identity and no caller context inward.
  assert.equal(memdaCalls.length, 1);
  assert.equal(memdaCalls[0].url, readthrough.MEMDA_READ_PATH);
  assert.equal(memdaCalls[0].authorization, `Bearer ${MEMDA_TOKEN}`);
  assert.deepEqual(Object.keys(memdaCalls[0].body).sort(), ['operation', 'payload', 'v']);
  assert.deepEqual(memdaCalls[0].body.payload, envelope().payload);
  assert.equal(readthrough.pendingCount(), 0, 'the capacity is released');
});

test('the forwarded envelope preserves the caller digest, target and payload bytes exactly', async () => {
  let seen = null;
  const recorder = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url.startsWith(readthrough.MANIFEST_PATH)) {
        sendJson(res, 200, { instanceId: PRIMARY_ID });
        return;
      }
      seen = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      sendJson(res, 503, { ok: false, code: 'population_read_home_unavailable' });
    });
  });
  await new Promise((resolve) => recorder.listen(0, '127.0.0.1', resolve));
  memberRows = [rowFor(PRIMARY_ID, [`http://127.0.0.1:${recorder.address().port}`])];
  try {
    const payload = { query: 'Example  with  spaces', limit: 5, filters: { memoryIds: [MEMORY_ID] } };
    const result = await callRoute(envelope({ payload }), localAuth());
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'population_read_home_unavailable', 'a named home refusal is never an empty success');
    assert.deepEqual(seen, envelope({ payload }));
  } finally {
    await new Promise((resolve) => recorder.close(resolve));
  }
});

test('an untyped failure from the primary is sanitized: one generic named refusal, no upstream body echoed', async () => {
  const recorder = http.createServer((req, res) => {
    if (req.url.startsWith(readthrough.MANIFEST_PATH)) {
      sendJson(res, 200, { instanceId: PRIMARY_ID });
      return;
    }
    req.on('end', () => sendJson(res, 500, {
      ok: false,
      code: 'internal_boom',
      detail: '/var/secret/stack',
      result: { leaked: true },
    }));
    req.resume();
  });
  await new Promise((resolve) => recorder.listen(0, '127.0.0.1', resolve));
  memberRows = [rowFor(PRIMARY_ID, [`http://127.0.0.1:${recorder.address().port}`])];
  try {
    const result = await callRoute(envelope(), localAuth());
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'population_read_unavailable', 'an unknown upstream code never becomes ours');
    assert.deepEqual(Object.keys(result.body).sort(), ['code', 'ok', 'partial'], 'nothing of the upstream body travels');
    assert.equal(result.body.result, undefined, 'an error never carries a result');
  } finally {
    await new Promise((resolve) => recorder.close(resolve));
  }
});

test('a success from the primary is accepted only for THIS request: missing digest, mismatched digest and another operation publish no result', async () => {
  const goodDigest = assignmentDigest(ASSIGNMENT);
  const answers = [];
  const recorder = http.createServer((req, res) => {
    if (req.url.startsWith(readthrough.MANIFEST_PATH)) {
      sendJson(res, 200, { instanceId: PRIMARY_ID });
      return;
    }
    req.on('end', () => sendJson(res, 200, answers.shift()));
    req.resume();
  });
  await new Promise((resolve) => recorder.listen(0, '127.0.0.1', resolve));
  memberRows = [rowFor(PRIMARY_ID, [`http://127.0.0.1:${recorder.address().port}`])];
  const cases = [
    [{ ok: true, operation: 'memory.search', result: { leaked: 1 } }, 502, 'population_read_failed', 'a missing digest'],
    [{ ok: true, operation: 'memory.search', assignmentDigest: 'not-the-digest', result: { leaked: 1 } }, 409, 'population_read_assignment_mismatch', 'a mismatched digest'],
    [{ ok: true, operation: 'brain.read', assignmentDigest: goodDigest, result: { leaked: 1 } }, 502, 'population_read_failed', 'another operation'],
  ];
  try {
    for (const [answer, status, code, label] of cases) {
      answers.push(answer);
      const result = await callRoute(envelope(), localAuth());
      assert.equal(result.status, status, `${label}: ${JSON.stringify(result.body)}`);
      assert.equal(result.body.code, code, label);
      assert.equal(result.body.ok, false, label);
      assert.equal(result.body.result, undefined, `${label}: no result is published`);
      assert.equal(result.body.assignmentDigest, undefined, `${label}: the box never stamps its own digest on it`);
    }
  } finally {
    await new Promise((resolve) => recorder.close(resolve));
  }
});

// ------------------------------------------------------------------------------------------------
// the identity guards.
// ------------------------------------------------------------------------------------------------

test('a non-loopback caller is refused even when it claims isLoopback, and never reaches the network', async () => {
  const result = await callRoute(envelope(), localAuth({ isLoopback: true }), {
    headers: { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' },
  });
  assert.equal(result.status, 403);
  assert.equal(result.body.code, 'population_read_loopback_required');
  assert.equal(primaryCalls.length, 0);
  assert.equal(memdaCalls.length, 0);
});

test('a peer on a NON-primary is refused instead of proxied, and nothing is written', async () => {
  const result = await callRoute(
    envelope(),
    peerAuth({ peerInstanceId: MEMBER_ID }),
    { headers: { authorization: `Bearer ${CURRENT_TOKEN}`, 'x-ctm-sync-peer': MEMBER_ID } },
  );
  assert.equal(result.status, 403);
  assert.equal(result.body.code, 'population_read_not_primary');
  assert.equal(primaryCalls.length, 0, 'a non-primary never proxies a peer onward');
  assert.equal(memdaCalls.length, 0);
});

test('a stale secret, an unknown source, a disabled row, a reach grant and an unauthenticated caller are each named', async () => {
  const staleSecret = await callRoute(envelope(), peerAuth({ peerInstanceId: MEMBER_ID }), {
    headers: { authorization: 'Bearer ctmpool1_poolsecret.grace', 'x-ctm-sync-peer': MEMBER_ID },
  });
  assert.equal(staleSecret.status, 403);
  assert.equal(staleSecret.body.code, 'population_read_secret_stale');

  const unknownSource = await callRoute(envelope(), peerAuth({ peerInstanceId: 'nobody' }), {
    headers: { authorization: `Bearer ${CURRENT_TOKEN}`, 'x-ctm-sync-peer': 'nobody' },
  });
  assert.equal(unknownSource.body.code, 'population_read_source_unknown');

  const disabledRow = await callRoute(envelope(), peerAuth({ peerInstanceId: OTHER_ID }), {
    headers: { authorization: `Bearer ${CURRENT_TOKEN}`, 'x-ctm-sync-peer': OTHER_ID },
  });
  assert.equal(disabledRow.body.code, 'population_read_source_unknown');

  const noPeerControl = await callRoute(envelope(), peerAuth({ peerInstanceId: MEMBER_ID, scopes: new Set(['sync']) }), {
    headers: { authorization: `Bearer ${CURRENT_TOKEN}`, 'x-ctm-sync-peer': MEMBER_ID },
  });
  assert.equal(noPeerControl.body.code, 'population_read_peer_required');

  const whitespaceId = await callRoute(envelope(), peerAuth({ peerInstanceId: ' hub ' }), {
    headers: { authorization: `Bearer ${CURRENT_TOKEN}`, 'x-ctm-sync-peer': ' hub ' },
  });
  assert.equal(whitespaceId.body.code, 'population_read_peer_required');

  const reach = await callRoute(envelope(), localAuth({ source: 'reach-grant' }));
  assert.equal(reach.status, 403);
  assert.equal(reach.body.code, 'population_read_reach_forbidden');

  const unauthenticated = await callRoute(envelope(), { authenticated: false });
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.body.code, 'unauthorized');

  assert.equal(primaryCalls.length, 0);
  assert.equal(memdaCalls.length, 0);
});

test('a wrong digest, a wrong target and an unconfigured box are refused before any body or dispatch', async () => {
  const wrongDigest = await callRoute(envelope({ assignmentDigest: 'not-the-digest' }), localAuth());
  assert.equal(wrongDigest.status, 409);
  assert.equal(wrongDigest.body.code, 'population_read_assignment_mismatch');

  const wrongTarget = await callRoute(envelope({ targetInstanceId: STANDBY_ID }), localAuth());
  assert.equal(wrongTarget.status, 400);
  assert.equal(wrongTarget.body.code, 'population_read_target_mismatch');

  memberView = { configured: false, revision: 0, assignment: null };
  const unconfigured = await callRoute(envelope(), localAuth());
  assert.equal(unconfigured.status, 409);
  assert.equal(unconfigured.body.code, 'population_setup_required');

  assert.equal(primaryCalls.length, 0);
  assert.equal(memdaCalls.length, 0);
});

test('a peer asking the PRIMARY is served locally, with zero remote hops', async () => {
  memdaAnswer = (body) => ({ status: 200, body: { ok: true, operation: body.operation, result: { facts: [{ id: 'k1' }] } } });
  const req = fakeReq({
    body: envelope(),
    auth: peerAuth({ peerInstanceId: MEMBER_ID }),
    headers: { authorization: `Bearer ${CURRENT_TOKEN}`, 'x-ctm-sync-peer': MEMBER_ID, host: '127.0.0.1:3456' },
  });
  const outcome = await primaryInstance.handleRead(req, envelope(), {});
  assert.equal(outcome.status, 200, JSON.stringify(outcome.body));
  assert.deepEqual(outcome.body.result, { facts: [{ id: 'k1' }] });
  assert.equal(memdaCalls.length, 1, 'served from the co-located Memda');
  assert.equal(primaryCalls.length, 0, 'the primary serves locally: no remote hop and no recursion');
});

test('the primary refuses to serve without its role, in a non-coordinating state, or without the home', async () => {
  memdaAnswer = () => ({ status: 200, body: { ok: true, result: {} } });

  configurePrimary({ role: { configured: false, enabled: false, state: 'unconfigured' } });
  const noRole = await callRoute(envelope(), localAuth());
  assert.equal(noRole.status, 409);
  assert.equal(noRole.body.code, 'population_read_role_unavailable');

  configurePrimary({ role: { configured: true, enabled: true, state: 'draining' } });
  const draining = await callRoute(envelope(), localAuth());
  assert.equal(draining.body.code, 'population_read_role_unavailable');

  configurePrimary({ home: OTHER_ID });
  const wrongHome = await callRoute(envelope(), localAuth());
  assert.equal(wrongHome.status, 409);
  assert.equal(wrongHome.body.code, 'population_read_home_mismatch');

  assert.equal(memdaCalls.length, 0, 'nothing is served without the authority to serve it');
});

test('a role lost WHILE the home is answering is refused, never published', async () => {
  let roleState = { configured: true, enabled: true, state: 'ready' };
  const instance = readthrough.createPopulationReadthrough({
    config: () => assignmentView(PRIMARY_ID),
    identity: () => PRIMARY_ID,
    pool: () => memberPool,
    machineRegistry: { listMachines: () => memberRows },
    role: () => roleState,
    responsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: PRIMARY_ID, revision: 1, updatedAt: 1 } }),
    memda: {
      requestJson: async () => {
        roleState = { configured: false, enabled: false, state: 'unconfigured' };
        return { status: 200, json: { ok: true, operation: 'memory.search', result: { results: [{ id: MEMORY_ID }] } } };
      },
    },
  });
  const outcome = await instance.handleRead(fakeReq({ body: envelope(), auth: localAuth() }), envelope(), {});
  assert.equal(outcome.status, 409);
  assert.equal(outcome.body.code, 'population_read_role_unavailable');
});

// ------------------------------------------------------------------------------------------------
// the CLOSED operation surface.
// ------------------------------------------------------------------------------------------------

test('the closed vocabulary refuses unknown operations, tools, methods and any actor/bypass field', async () => {
  const cases = [
    [envelope({ operation: 'ask_memda' }), 'population_read_operation_not_allowed'],
    [envelope({ operation: 'hub.list' }), 'population_read_operation_not_allowed'],
    [envelope({ operation: 'basic.tool', payload: { name: 'hub_create' } }), 'population_read_tool_not_allowed'],
    [envelope({ operation: 'brain.read', payload: { method: 'writeBrain', args: [] } }), 'population_read_method_not_allowed'],
    [envelope({ operation: 'api.read', payload: { operation: 'remember', payload: {} } }), 'population_read_operation_not_allowed'],
    [{ ...envelope(), actor: MEMBER_ID }, 'population_read_forbidden_field'],
    [{ ...envelope(), payload: { query: 'x', plugins: true } }, 'population_read_forbidden_field'],
    [envelope({ payload: { query: 'x', filters: { method: 'search' } } }), 'population_read_forbidden_field'],
    [envelope({ operation: 'brain.read', payload: { method: 'listPeople', args: [{ bypass: true }] } }), 'population_read_forbidden_field'],
    [envelope({ payload: { query: 'x', context: { owner: true } } }), 'population_read_forbidden_field'],
    [{ ...envelope(), v: 2 }, 'population_read_unsupported_version'],
  ];
  for (const [body, code] of cases) {
    const result = await callRoute(body, localAuth());
    assert.equal(result.status, 400, `${code}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.code, code, JSON.stringify(body));
    assert.equal(result.body.partial, true);
  }
  assert.equal(primaryCalls.length, 0, 'a refused operation costs no network round trip');
  assert.equal(memdaCalls.length, 0, 'a refused operation costs no memory read');
});

test('every allowed inner name is forwarded verbatim, and the inner body stays exactly three keys', async () => {
  memdaAnswer = (body) => ({ status: 200, body: { ok: true, operation: body.operation, result: { echo: body.payload } } });
  for (const name of readthrough.REMOTE_BASIC_TOOLS) {
    const result = await callRoute(envelope({ operation: 'basic.tool', payload: { name, args: { q: name } } }), localAuth());
    assert.equal(result.status, 200, `${name}: ${JSON.stringify(result.body)}`);
  }
  for (const method of readthrough.BRAIN_READ_METHODS) {
    const result = await callRoute(envelope({ operation: 'brain.read', payload: { method, args: ['x'] } }), localAuth());
    assert.equal(result.status, 200, `${method}: ${JSON.stringify(result.body)}`);
  }
  for (const operation of readthrough.API_READ_OPERATIONS) {
    const result = await callRoute(envelope({ operation: 'api.read', payload: { operation, payload: { q: 1 } } }), localAuth());
    assert.equal(result.status, 200, `${operation}: ${JSON.stringify(result.body)}`);
  }
  const expected = readthrough.REMOTE_BASIC_TOOLS.length + readthrough.BRAIN_READ_METHODS.length + readthrough.API_READ_OPERATIONS.length;
  assert.equal(memdaCalls.length, expected);
  for (const call of memdaCalls) assert.deepEqual(Object.keys(call.body).sort(), ['operation', 'payload', 'v']);
});

// ------------------------------------------------------------------------------------------------
// bounds, abort, disconnect and the fence.
// ------------------------------------------------------------------------------------------------

test('an oversize home result is a named 413 and the capacity is still released', async () => {
  const huge = 'x'.repeat(2 * 1024 * 1024 + 1024);
  memdaAnswer = () => ({ status: 200, body: { ok: true, result: { blob: huge } } });
  const result = await callRoute(envelope(), localAuth());
  assert.equal(result.status, 413, JSON.stringify(result.body).slice(0, 120));
  assert.equal(result.body.code, 'population_read_response_too_large');
  assert.equal(readthrough.pendingCount(), 0);
});

test('a caller abort propagates as a named refusal and releases the capacity', async () => {
  let release = null;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  manifestGate = () => gate;
  const started = armManifestStarted();
  const controller = new AbortController();
  const req = fakeReq({ body: envelope(), auth: localAuth() });
  const pending = readthrough.handleRead(req, envelope(), { signal: controller.signal });
  // An explicit causal barrier: the REAL listener resolved `started` from inside its manifest
  // handler, so the probe is at the primary and the abort now decides the outcome.
  await started;
  assert.equal(primaryCalls.length, 1, 'the identity probe reached the primary');
  controller.abort(new Error('caller went away'));
  release();
  const result = await pending;
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'population_read_aborted');
  assert.equal(readthrough.pendingCount(), 0);
  assert.equal(readPosts().length, 0, 'an aborted read never POSTs');
});

test('an assignment change between the identity probe and the POST stops the request', async () => {
  let release = null;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  manifestGate = () => gate;
  const started = armManifestStarted();
  const pending = readthrough.handleRead(fakeReq({ body: envelope(), auth: localAuth() }), envelope(), {});
  await started;
  assert.equal(primaryCalls.length, 1, 'the identity probe reached the primary');
  // The owner rewrites the assignment while the probe is in flight: a NEW primary and a NEW digest.
  memberView = assignmentView(MEMBER_ID, {
    revision: 4,
    assignment: { ...ASSIGNMENT, revision: 4, coordinatorIds: [STANDBY_ID, MEMBER_ID] },
  });
  release();
  const result = await pending;
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'population_read_target_changed');
  assert.equal(readPosts().length, 0, 'no POST after the assignment moved');
});

test('identical concurrent reads are coalesced into ONE upstream sequence, per source only', async () => {
  let release = null;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  manifestGate = () => gate;
  memdaAnswer = (body) => ({ status: 200, body: { ok: true, operation: body.operation, result: { ok: 1 } } });
  const started = armManifestStarted();
  const first = callRoute(envelope(), localAuth());
  const second = callRoute(envelope(), localAuth());
  await started;
  assert.equal(primaryCalls.length, 1, 'the coalesced pair made exactly one probe');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(primaryCalls.filter((call) => call.pathname === readthrough.MANIFEST_PATH).length, 1, 'one probe for the coalesced pair');
  assert.equal(readPosts().length, 1, 'one POST for the coalesced pair');
  assert.equal(memdaCalls.length, 1);
  // The coalescing key includes the payload: a DIFFERENT read is never answered from the first one.
  const different = await callRoute(envelope({ payload: { query: 'other', limit: 5 } }), localAuth());
  assert.equal(different.status, 200, JSON.stringify(different.body));
  assert.equal(readPosts().length, 2);
});

test('a manifest for another machine and an oversize manifest both refuse by name with no POST', async () => {
  manifestAnswer = () => ({ status: 200, body: { instanceId: OTHER_ID } });
  const wrongIdentity = await callRoute(envelope(), localAuth());
  assert.equal(wrongIdentity.status, 503);
  assert.equal(wrongIdentity.body.code, 'population_read_unavailable');
  assert.equal(readPosts().length, 0);

  primaryCalls = [];
  manifestAnswer = () => ({ status: 200, raw: `{"instanceId":"${PRIMARY_ID}","pad":"${'x'.repeat(70 * 1024)}"}` });
  const oversizeManifest = await callRoute(envelope(), localAuth());
  assert.equal(oversizeManifest.status, 503);
  assert.equal(readPosts().length, 0);
});

test('an unreachable primary, a missing row and a userinfo/query URL are each named, never dialled around', async () => {
  memberRows = [rowFor(PRIMARY_ID, ['http://127.0.0.1:1'])];
  const unreachable = await callRoute(envelope(), localAuth());
  assert.equal(unreachable.status, 503);
  assert.equal(unreachable.body.code, 'population_read_unavailable');
  assert.equal(readPosts().length, 0);

  memberRows = [];
  const missing = await callRoute(envelope(), localAuth());
  assert.equal(missing.status, 503);
  assert.equal(missing.body.code, 'population_read_primary_missing');

  memberRows = [rowFor(PRIMARY_ID, ['http://user:pass@127.0.0.1:1', 'http://127.0.0.1:1/?x=1'])];
  const userinfo = await callRoute(envelope(), localAuth());
  assert.equal(userinfo.body.code, 'population_read_primary_missing');
});

// ------------------------------------------------------------------------------------------------
// the refusal DETAIL — a stable `cause` sub-code (and, where the home hop
// is the one that failed, the home's `upstreamStatus`) on EVERY `population_read_failed` site. The
// top-level `code`/`status` are the OLD ones; the detail is purely additive.
// ------------------------------------------------------------------------------------------------

test('a primary answer with no digest / another operation names its cause', async () => {
  const goodDigest = assignmentDigest(ASSIGNMENT);
  const answers = [];
  const recorder = http.createServer((req, res) => {
    if (req.url.startsWith(readthrough.MANIFEST_PATH)) {
      sendJson(res, 200, { instanceId: PRIMARY_ID });
      return;
    }
    req.on('end', () => sendJson(res, 200, answers.shift()));
    req.resume();
  });
  await new Promise((resolve) => recorder.listen(0, '127.0.0.1', resolve));
  memberRows = [rowFor(PRIMARY_ID, [`http://127.0.0.1:${recorder.address().port}`])];
  try {
    answers.push({ ok: true, operation: 'memory.search', result: { leaked: 1 } });
    const noDigest = await callRoute(envelope(), localAuth());
    assert.equal(noDigest.status, 502, JSON.stringify(noDigest.body));
    assert.equal(noDigest.body.code, 'population_read_failed', 'the top-level code is unchanged');
    assert.equal(noDigest.body.partial, true);
    assert.equal(noDigest.body.cause, 'upstream_missing_digest');
    assert.equal(noDigest.body.upstreamStatus, undefined, 'this site knows no upstream HTTP status');

    answers.push({ ok: true, operation: 'brain.read', assignmentDigest: goodDigest, result: { leaked: 1 } });
    const wrongOp = await callRoute(envelope(), localAuth());
    assert.equal(wrongOp.status, 502, JSON.stringify(wrongOp.body));
    assert.equal(wrongOp.body.code, 'population_read_failed');
    assert.equal(wrongOp.body.cause, 'upstream_operation_mismatch');
    assert.equal(wrongOp.body.upstreamStatus, undefined);
  } finally {
    await new Promise((resolve) => recorder.close(resolve));
  }
});

test('the co-located home refusal names its site and the home HTTP status', async () => {
  // :914 — a home that answered with a NON-JSON body (its own HTTP status is carried as upstreamStatus).
  memdaAnswer = () => ({ status: 500, raw: 'this is not json at all' });
  const nonJson = await callRoute(envelope(), localAuth());
  assert.equal(nonJson.status, 502, JSON.stringify(nonJson.body));
  assert.equal(nonJson.body.code, 'population_read_failed', 'the top-level code is unchanged');
  assert.equal(nonJson.body.cause, 'home_non_json');
  assert.equal(nonJson.body.upstreamStatus, 500, 'the home hop status travels with the cause');

  // :918 — the home refused with no code at all.
  memdaAnswer = () => ({ status: 503, raw: '{}' });
  const unnamed = await callRoute(envelope(), localAuth());
  assert.equal(unnamed.status, 502, JSON.stringify(unnamed.body));
  assert.equal(unnamed.body.code, 'population_read_failed');
  assert.equal(unnamed.body.cause, 'home_refused_unnamed');
  assert.equal(unnamed.body.upstreamStatus, 503);

  // :918 — the home refused with a NAMED code, which is passed through verbatim (its cause is generic).
  memdaAnswer = () => ({ status: 200, body: { ok: false, code: 'population_read_home_unavailable' } });
  const named = await callRoute(envelope(), localAuth());
  assert.equal(named.status, 503, JSON.stringify(named.body));
  assert.equal(named.body.code, 'population_read_home_unavailable', 'a known home code is still propagated');
  assert.equal(named.body.cause, 'home_refused');
  assert.equal(named.body.upstreamStatus, 200);

  // :924 — the home answered a DIFFERENT operation for this request.
  memdaAnswer = () => ({ status: 200, body: { ok: true, operation: 'brain.read', result: { leaked: 1 } } });
  const wrongOp = await callRoute(envelope(), localAuth());
  assert.equal(wrongOp.status, 502, JSON.stringify(wrongOp.body));
  assert.equal(wrongOp.body.code, 'population_read_failed');
  assert.equal(wrongOp.body.cause, 'home_operation_mismatch');
  assert.equal(wrongOp.body.upstreamStatus, undefined);
});

test('the wire handler names its own site when the read-through answers without a body', async () => {
  populationReadApi.configure({ readthrough: { handleRead: async () => ({ status: 502 }) } });
  try {
    const req = fakeReq({ body: envelope(), auth: localAuth() });
    const res = fakeRes();
    await populationReadApi.handlePopulationRead(req, res);
    await res.done;
    assert.equal(res.status, 502);
    assert.equal(res.json().code, 'population_read_failed');
    assert.equal(res.json().partial, true);
    assert.equal(res.json().cause, 'handler_no_body');
  } finally {
    populationReadApi._resetForTests();
    configureMember();
  }
});

test('the wire handler names its own site and the error NAME when the read-through throws', async () => {
  const boom = Object.assign(new Error('/var/secret/stack trace must never travel'), { code: 'handler_dependency_boom' });
  populationReadApi.configure({ readthrough: { handleRead: async () => { throw boom; } } });
  try {
    const req = fakeReq({ body: envelope(), auth: localAuth() });
    const res = fakeRes();
    await populationReadApi.handlePopulationRead(req, res);
    await res.done;
    assert.equal(res.status, 503);
    assert.equal(res.json().code, 'population_read_failed');
    assert.equal(res.json().cause, 'handler_threw');
    assert.equal(res.json().error, 'handler_dependency_boom', 'the error CODE is reported, never the message');
    assert.ok(!res.raw.includes('/var/secret'), 'no message text and no stack leaks into the body');
  } finally {
    populationReadApi._resetForTests();
    configureMember();
  }
});

test('the hub-bridge read op names its own site when the read-through answers without a body', async () => {
  const op = populationOps.createPopulationReadOp({ readthrough: { handleRead: async () => undefined } });
  const payload = await op.run(envelope(), { machineInstanceId: MEMBER_ID });
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'population_read_failed');
  assert.equal(payload.partial, true);
  assert.equal(payload.cause, 'link_handler_no_body');
  assert.equal(payload.upstreamStatus, undefined, 'no status given -> the field is absent');

  // A read-through that refused WITH a status carries it onto the link payload.
  const withStatus = populationOps.createPopulationReadOp({ readthrough: { handleRead: async () => ({ status: 502 }) } });
  const payloadWithStatus = await withStatus.run(envelope(), { machineInstanceId: MEMBER_ID });
  assert.equal(payloadWithStatus.cause, 'link_handler_no_body');
  assert.equal(payloadWithStatus.upstreamStatus, 502);
});

test('a non-serialisable read answer keeps its named code and carries the cause on the thrown error', async () => {
  const circular = { ok: true, operation: 'memory.search' };
  circular.self = circular;
  const op = populationOps.createPopulationReadOp({ readthrough: { handleRead: async () => ({ status: 200, body: circular }) } });
  await assert.rejects(
    () => op.run(envelope(), { machineInstanceId: MEMBER_ID }),
    (err) => {
      assert.equal(err.code, 'population_read_failed', 'the named code is unchanged');
      assert.equal(err.cause_code, 'link_not_serialisable', 'the site rides the error as cause_code');
      assert.equal(err.message, 'the read answer is not JSON-serialisable', 'the message is unchanged');
      return true;
    },
  );
});

test('the helper exposes no local storage path: nothing here can read or write a local database', () => {
  // Exactly these CALLABLES, and none of them is a raw-storage entry point. The closed vocabulary is
  // a frozen DATA constant (a `BRAIN_READ_METHODS` array is a table, not a capability), so the pin is
  // on callable exports, never on a name regex over every export.
  const callable = Object.entries(readthrough)
    .filter(([, value]) => typeof value === 'function')
    .map(([key]) => key)
    .sort();
  assert.deepEqual(callable, [
    '_resetForTests',
    'classifyCaller',
    'configure',
    'createPopulationReadthrough',
    'dialCandidates',
    'handleMemberRead',
    'handleRead',
    'pendingCount',
    'registryMachines',
    'resolveAssignment',
    'servingAuthority',
    'statusForCode',
    'validatePinned',
    'validateRequest',
  ]);
  assert.deepEqual(callable.filter((key) => /db|brain|initdb|owner|writ|sql|storage/i.test(key)), []);
  assert.equal(typeof readthrough.handleRead, 'function');
  assert.equal(typeof readthrough.createPopulationReadthrough, 'function');
  // …and the closed tables stay frozen data a caller cannot mutate into a capability.
  for (const table of [readthrough.BRAIN_READ_METHODS, readthrough.REMOTE_BASIC_TOOLS, readthrough.API_READ_OPERATIONS, readthrough.POPULATION_READ_OPERATIONS]) {
    assert.ok(Object.isFrozen(table), 'the closed vocabulary is frozen');
    assert.ok(Array.isArray(table));
  }
});

// ------------------------------------------------------------------------------------------------
// the MEMBER
// read and the fan-out.
// ------------------------------------------------------------------------------------------------

const MEMBER_HOME = Object.freeze({
  results: [{ id: MEMORY_ID, content: 'Example launch plan, held on THIS member' }],
  source: { ok: true, source: 'memda-memory' },
});

/** A peer on a NON-primary instance: the member read's caller and the fan-out's refused caller. */
const MEMBER_PEER_HEADERS = Object.freeze({ authorization: `Bearer ${CURRENT_TOKEN}`, 'x-ctm-sync-peer': MEMBER_ID });

/** The member under test: its OWN read-through, wired to a stub co-located Memda and a dial spy. */
function memberInstance({ asks, dials }) {
  return readthrough.createPopulationReadthrough({
    // PRIMARY_ID is the assignment's primary, so this instance is a MEMBER and not the home.
    config: () => assignmentView(MEMBER_ID),
    identity: () => MEMBER_ID,
    pool: () => memberPool,
    machineRegistry: { listMachines: () => memberRows },
    peerHeadersFor: () => peerHeaders,
    fetch: async (url) => {
      dials.push(String(url));
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    },
    memda: {
      requestJson: async (pathname, options) => {
        asks.push({ pathname, body: options && options.body });
        return {
          status: 200,
          json: {
            ok: true,
            operation: options.body.operation,
            result: MEMBER_HOME,
            home_position: { origin: MEMBER_ID, seq: 7 },
          },
        };
      },
    },
  });
}

function memberReadBody(overrides = {}) {
  return { v: 1, operation: 'memory.search', payload: { query: 'Example launch plan', limit: 5 }, ...overrides };
}

test('a peer on a NON-primary is served from that member OWN co-located Memda, with no authority check and no forward', async () => {
  const asks = [];
  const dials = [];
  const instance = memberInstance({ asks, dials });
  const body = memberReadBody();

  const outcome = await instance.handleMemberRead(fakeReq({ body, auth: peerAuth({ peerInstanceId: MEMBER_ID }), headers: { ...MEMBER_PEER_HEADERS } }), body, {});
  assert.equal(outcome.status, 200, JSON.stringify(outcome.body));
  assert.equal(outcome.body.servedBy, 'member', 'the answer says it came from THIS member');
  assert.equal(outcome.body.instanceId, MEMBER_ID, 'and names the machine that served it');
  assert.deepEqual(outcome.body.result, MEMBER_HOME, 'the raw member result is published unchanged');
  assert.deepEqual(outcome.body.home_position, { origin: MEMBER_ID, seq: 7 }, 'the member own position is carried');
  // No home stamp rides a member answer: there is no assignment digest and no provenance row.
  assert.equal(outcome.body.assignmentDigest, undefined);
  assert.equal(outcome.body.provenance, undefined);

  // Served from the CO-LOCATED Memda through the real transport, with the three-key inner body.
  assert.equal(asks.length, 1, 'exactly one Memda call');
  assert.equal(asks[0].pathname, readthrough.MEMDA_READ_PATH);
  assert.deepEqual(Object.keys(asks[0].body).sort(), ['operation', 'payload', 'v']);
  assert.deepEqual(dials, [], 'NOTHING is forwarded and no manifest is probed');
  assert.equal(readthrough.pendingCount(), 0, 'the capacity is released');

  // The counterfactual: the SAME instance, the SAME peer, on the ordinary read path is refused —
  // the member read is genuinely a new serving path, not the home path in disguise.
  const asHomeRead = await instance.handleRead(fakeReq({ body: envelope(), auth: peerAuth({ peerInstanceId: MEMBER_ID }), headers: { ...MEMBER_PEER_HEADERS } }), envelope(), {});
  assert.equal(asHomeRead.status, 403);
  assert.equal(asHomeRead.body.code, 'population_read_not_primary');
});

test('a local caller and an operation outside the fan-out set are each refused by name', async () => {
  const asks = [];
  const dials = [];
  const instance = memberInstance({ asks, dials });

  const local = await instance.handleMemberRead(fakeReq({ body: memberReadBody(), auth: localAuth() }), memberReadBody(), {});
  assert.equal(local.status, 403);
  assert.equal(local.body.code, 'population_read_peer_required');

  const outside = memberReadBody({ operation: 'basic.tool', payload: { name: 'knowledge_query', args: {} } });
  const notAllowed = await instance.handleMemberRead(
    fakeReq({ body: outside, auth: peerAuth({ peerInstanceId: MEMBER_ID }), headers: { ...MEMBER_PEER_HEADERS } }),
    outside,
    {},
  );
  assert.equal(notAllowed.status, 400, JSON.stringify(notAllowed.body));
  assert.equal(notAllowed.body.code, 'population_read_operation_not_allowed');
  assert.equal(notAllowed.body.operation, 'basic.tool');

  assert.equal(asks.length, 0, 'a refused member read costs no Memda call');
  assert.deepEqual(dials, [], 'and no dial');
});

test('only a LOCAL caller may ask for scope:members — a peer is refused 403 and nothing is asked', async () => {
  const peer = await callRoute({ ...memberReadBody(), scope: 'members' }, peerAuth({ peerInstanceId: MEMBER_ID }), {
    headers: { ...MEMBER_PEER_HEADERS },
  });
  assert.equal(peer.status, 403, JSON.stringify(peer.body));
  assert.equal(peer.body.code, 'population_read_fanout_local_only');
  assert.equal(primaryCalls.length, 0, 'a refused fan-out dials nothing');
  assert.equal(memdaCalls.length, 0);

  // A LOCAL caller may fan out, but only over the four merged read operations, and only with a
  // deadline that LOWERS the member default.
  const notAllowed = await callRoute({ ...memberReadBody({ operation: 'basic.tool', payload: { name: 'knowledge_query', args: {} } }), scope: 'members' }, localAuth());
  assert.equal(notAllowed.status, 400);
  assert.equal(notAllowed.body.code, 'population_read_operation_not_allowed');

  const tooLong = await callRoute({ ...memberReadBody(), scope: 'members', deadlineMs: readthrough.MEMBER_READ_DEADLINE_MS + 1 }, localAuth());
  assert.equal(tooLong.status, 400, JSON.stringify(tooLong.body));
  assert.equal(tooLong.body.code, 'population_read_request_invalid');

  const zero = await callRoute({ ...memberReadBody(), scope: 'members', deadlineMs: 0 }, localAuth());
  assert.equal(zero.status, 400);
  assert.equal(zero.body.code, 'population_read_request_invalid');
  assert.equal(memdaCalls.length, 0, 'no fan-out leg ran on this (member) instance');
});

test('the fan-out asks every OTHER enabled member in parallel, cuts a late leg at its deadline and caps the leg payload', async () => {
  const SELF_ROW = MEMBER_ID;
  const A = 'member-a';
  const B = 'member-b';
  const C = 'member-c';
  const DISABLED = 'member-d';
  memberRows = [
    rowFor(SELF_ROW, ['http://member.invalid']),
    rowFor(A, ['http://a.invalid']),
    rowFor(B, ['http://b.invalid']),
    rowFor(C, ['http://c.invalid']),
    rowFor(DISABLED, ['http://d.invalid'], { enabled: 0 }),
  ];
  memberPool = makePool([SELF_ROW, A, B, C, DISABLED]);

  const asked = [];
  const DEADLINE_MS = 200;
  readthrough.configure({
    callMember: (op, legEnvelope, memberId, deadlineMs) => {
      asked.push({ op, envelope: legEnvelope, memberId, deadlineMs });
      if (memberId === A) {
        return Promise.resolve({
          ok: true,
          result: {
            ok: true,
            operation: legEnvelope.operation,
            result: { results: [{ id: 'mem-a' }] },
            servedBy: 'member',
            home_position: { origin: A, seq: 3 },
          },
        });
      }
      if (memberId === B) return Promise.resolve({ ok: false, error: { code: 'target_unavailable' } });
      // C never answers: the leg must be CUT at its deadline instead of being awaited.
      return new Promise(() => {});
    },
  });

  const result = await callRoute({ ...memberReadBody({ payload: { query: 'Example launch plan', limit: 5000 } }), scope: 'members', deadlineMs: DEADLINE_MS }, localAuth());
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  assert.equal(result.body.operation, 'memory.search');
  assert.equal(result.body.scope, 'members');

  // Registry order, one entry per eligible member, nothing else.
  assert.deepEqual(result.body.members.map((m) => m.instanceId), [A, B, C]);

  const [legA, legB, legC] = result.body.members;
  assert.equal(legA.ok, true, 'A answered');
  assert.deepEqual(legA.result, { results: [{ id: 'mem-a' }] });
  assert.equal(legA.name, A);
  assert.deepEqual(legA.position, { origin: A, seq: 3 }, 'the member own position is carried');
  assert.equal(legB.ok, false, 'B resolved a named refusal');
  assert.equal(legB.code, 'target_unavailable');
  assert.equal(legC.ok, false, 'C never answered, so its leg was cut');
  assert.equal(legC.code, 'member_deadline');
  for (const leg of result.body.members) assert.ok(Number.isInteger(leg.ms), `${leg.name}: ms is an integer`);

  // The deadline was the INJECTED one (it can only lower the member default), and the fan-out
  // returned as soon as the late leg was cut — C never resolves, so a fan-out that waited for it
  // could not return at all.
  assert.ok(legC.ms >= DEADLINE_MS && legC.ms < readthrough.MEMBER_READ_DEADLINE_MS, `C was cut at its own deadline, not the default (${legC.ms} ms)`);
  assert.equal(asked.length, 3, 'exactly the three eligible members were asked');
  assert.deepEqual(asked.map((entry) => entry.memberId), [A, B, C], 'in registry order');
  assert.equal(asked.some((entry) => entry.memberId === SELF_ROW), false, 'this machine is never asked for its own brain');
  assert.equal(asked.some((entry) => entry.memberId === DISABLED), false, 'a disabled row is never asked');
  for (const entry of asked) {
    assert.equal(entry.op, 'population.member_read', 'the leg rides the member-read op');
    assert.equal(entry.deadlineMs, DEADLINE_MS, 'each leg gets the request deadline');
    assert.deepEqual(entry.envelope, { v: 1, operation: 'memory.search', payload: { query: 'Example launch plan', limit: readthrough.MEMBER_LEG_LIMIT_MAX } });
  }
  assert.equal(readthrough.pendingCount(), 0, 'the capacity is released');
});

// A leg cut at its deadline reports AT LEAST the deadline. `runMemberLeg` (lib/population-member-read.js)
// times the leg with `ctx.nowMs()`, but the cut is a libuv timer, which can fire ~1 ms EARLY against the
// wall clock (`loop->time` is cached per loop iteration, and both `Date.now()` and a monotonic reader
// round) — a raw report can then land 1 ms short of the deadline. The clock
// is INJECTED here, so the 1 ms-short read is deterministic rather than a race.
test('a leg cut at its deadline reports AT LEAST the deadline, even when the clock reads 1 ms short', async () => {
  const SELF_ROW = MEMBER_ID;
  const A = 'member-a';
  memberRows = [rowFor(SELF_ROW, ['http://member.invalid']), rowFor(A, ['http://a.invalid'])];
  memberPool = makePool([SELF_ROW, A]);

  const DEADLINE_MS = 30; // a real (small) timer; the leg's OWN clock is what this assertion pins
  const clockReads = [];
  readthrough.configure({
    // First read = the leg's start (0); the cut then reads ONE ms short of the deadline, so the raw
    // measurement is 29 and only the clamp can turn it into 30.
    now: () => {
      const value = clockReads.length === 0 ? 0 : DEADLINE_MS - 1;
      clockReads.push(value);
      return value;
    },
    callMember: () => new Promise(() => {}), // A never answers, so its leg is cut at the deadline
  });

  const result = await callRoute({ ...memberReadBody(), scope: 'members', deadlineMs: DEADLINE_MS }, localAuth());

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.members.map((member) => member.instanceId), [A], 'only the one eligible member');
  const [leg] = result.body.members;
  assert.equal(leg.code, 'member_deadline', 'the never-answering member was cut at its deadline');
  assert.equal(clockReads.length, 2, 'the leg read its clock exactly twice (start, cut)');
  assert.equal(clockReads[1] - clockReads[0], DEADLINE_MS - 1, 'the raw measurement really was one ms short');
  assert.equal(leg.ms, DEADLINE_MS, 'a `member_deadline` leg reports AT LEAST its deadline');
});
