'use strict';

// The LINK
// transport for the population read-through and the interest renewal.
//
// WHY A LINK. In this pool only the hub dials boxes: a box's registered address for its hub is not
// dialable at all (observed: `population_read_primary_missing` / connection refused), while the
// hub-bridge CONTROL link the hub opened into the box works. So a box's population read and its
// interest renewal must ride that link, exactly as `session.search` / `session.read` / `mcp.call` /
// `fs.read` already do.
//
//   box CTM (REAL lib/population-readthrough.js)
//     --link: population.read{the read envelope}-->  hub CTM (REAL lib/hub-bridge.js dispatcher,
//                                                    REAL lib/hub-bridge-population-ops.js,
//                                                    REAL read-through serve path)
//                                                        --> the co-located Memda (a fake endpoint,
//                                                            never a socket)
//
// THE LINK IS IN-PROCESS. The box's link client is a stub whose `call()` dispatches the frame on the
// SAME process's real hub bridge (`runLocalOp`) — the code under test is the real op, the real
// dispatcher and the real read-through; only the transport is in-process, so the test opens no port
// and no fetch is ever made. STATE is faked (pool, cached rows, assignment, hub role, responsibility
// row), never the guards.
//
// Pinned here: a box whose direct URL is unreachable reads through the link and gets the
// home's answer; an interest sent over the link yields a REAL admission on the hub; the closed
// vocabulary, the digest, the known-peer row and the 64 KiB bound all still refuse with their
// existing codes; a link that accepted the call and then failed is never retried over the direct
// path; the caller identity is the link's machine id even when `args` carries a forged one; and a
// machine-scoped op is reachable through the REAL dispatcher with NO caller session while a
// session-scoped op keeps `caller_session_not_on_machine`.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const readthrough = require('../lib/population-readthrough');
const runtimeModule = require('../lib/population-runtime');
const hubBridge = require('../lib/hub-bridge');
const populationOps = require('../lib/hub-bridge-population-ops');
const { assignmentDigest } = require('../lib/population-contract');

// Neutral fixture identities only: the pre-commit privacy scan rejects real machine names and IPs.
const HUB_ID = 'ctm-hub-fixture-3456-abc123';
const BOX_ID = 'ctm-box-fixture-3456-def456';
const FORGED_ID = 'ctm-forged-fixture-3456-999999';
// RFC 5737 TEST-NET-1: a documentation address that can never be dialled, i.e. the observed
// "a box cannot reach its hub" pool shape.
const HUB_URL = 'https://192.0.2.10:3456';
const POOL_ID = 'pool-fixture-readthrough';
const CURRENT_TOKEN = 'ctmpool1_poolsecret.current';

const ASSIGNMENT = Object.freeze({
  poolId: POOL_ID,
  authorityId: 'owner-fixture-1',
  revision: 4,
  coordinatorIds: [HUB_ID],
});

const HOME_MEMORY = Object.freeze({
  results: [{ id: 'mem-fixture-orion', content: 'Orion launch plan, held only on the home' }],
  source: { ok: true, source: 'memda-memory' },
});

function assignmentView(self) {
  return { configured: true, revision: ASSIGNMENT.revision, assignment: { ...ASSIGNMENT, coordinatorIds: [...ASSIGNMENT.coordinatorIds] }, self };
}

function makePool(members) {
  const set = new Set(members);
  return { poolId: () => POOL_ID, isMember: (id) => set.has(String(id)), isCurrent: (token) => token === CURRENT_TOKEN };
}

function rowFor(id, urls, extra = {}) {
  return { instanceId: id, displayName: id, enabled: 1, url: urls[0] || '', urls: [...urls], ...extra };
}

function envelope(overrides = {}) {
  return {
    v: 1,
    operation: 'memory.search',
    payload: { query: 'Orion launch plan', limit: 5 },
    assignmentDigest: assignmentDigest(ASSIGNMENT),
    targetInstanceId: HUB_ID,
    ...overrides,
  };
}

/** The box's local caller: an authenticated, provably on-box principal (never a peer claim). */
function localCaller() {
  return {
    headers: {},
    ctmAuth: { authenticated: true, isLoopback: true, source: 'device', scopes: new Set(['read']) },
  };
}

// ---- the hub half: the real dispatcher, the real op module, the real read-through --------------

let hubInstance = null; // the hub's own read-through (its own instance, never the process singleton)
let hubRuntime = null; // the hub's own admission runtime (REAL code, injected config)
let memdaCalls = []; // what the co-located Memda was asked
let memdaAnswer = null; // (body) => the json body the fake home answers with
let linkCalls = []; // every frame the box put on the link
let directDials = []; // every DIRECT dial the box attempted (must stay empty on the link path)
let decideCalls = 0;
let linkVerdict = null; // () => the verdict the fake link answers with (null = dispatch for real)

function fakeHubMemda() {
  return {
    requestJson: async (pathname, options) => {
      memdaCalls.push({ pathname, body: options && options.body });
      const answer = memdaAnswer
        ? memdaAnswer(options && options.body)
        : { ok: true, operation: options && options.body && options.body.operation, result: HOME_MEMORY };
      return { status: 200, json: answer };
    },
  };
}

/** The box's link client: a real frame on the real hub dispatcher, in-process. */
function boxLinkClient() {
  return {
    listHubs: () => [{ hubInstanceId: HUB_ID, hubDisplayName: 'hub-fixture' }],
    call: async (request) => {
      linkCalls.push({ ...request });
      if (linkVerdict) return linkVerdict(request);
      // The REAL dispatcher primitive, with the id the link authenticated and NO caller session.
      return hubBridge.runLocalOp(request.op, request.args, {
        machineInstanceId: BOX_ID,
        callerSessionId: String(request.callerSessionId || ''),
        via: 'none',
      });
    },
  };
}

function configureHub(hubOverrides = {}) {
  populationOps._resetProvidersForTests();
  hubInstance = readthrough.createPopulationReadthrough({
    config: () => assignmentView(HUB_ID),
    identity: () => HUB_ID,
    pool: () => makePool([HUB_ID, BOX_ID, FORGED_ID]),
    machineRegistry: {
      listMachines: () => [
        rowFor(HUB_ID, [HUB_URL], { health: 'reachable' }),
        rowFor(BOX_ID, ['https://192.0.2.11:3456'], { health: 'unknown' }),
        // A second known, enabled member: the identity the LINK names decides the caller, and `args`
        // can neither borrow it nor redirect a read to it.
        rowFor(FORGED_ID, ['https://192.0.2.12:3456'], { health: 'unknown' }),
      ],
    },
    role: () => ({ configured: true, enabled: true, state: 'ready' }),
    responsibilities: () => ({
      'memory-home': { name: 'memory-home', assigneeInstanceId: HUB_ID, revision: 1, updatedAt: 1 },
      'fleet-updates': null,
    }),
    memda: fakeHubMemda(),
  });
  hubRuntime = runtimeModule.createPopulationRuntime({
    configuration: () => ({ configured: true, assignment: ASSIGNMENT }),
    selfInstanceId: () => HUB_ID,
    poolId: () => POOL_ID,
    role: () => ({ configured: true, enabled: true, state: 'ready' }),
    machineRow: (id) => (String(id) === BOX_ID ? { instanceId: BOX_ID, enabled: 1 } : null),
    allowAmbient: () => true,
    now: () => 1000,
    wallNow: () => 1_700_000_000_000,
    sendInterest: async () => ({ ok: false, code: 'population_transport_unavailable' }),
  });
  hubBridge._resetForTests();
  hubBridge.configure({
    now: () => 1_700_000_000_000,
    selfIdentity: () => ({ instanceId: HUB_ID, displayName: 'hub-fixture' }),
    getMirrorSessionMachine: () => null,
    decide: () => { decideCalls += 1; return { allow: true }; },
    audit: () => {},
    ...hubOverrides,
  });
  // The PRODUCTION wiring: the population modules install their own handles (lib/population-runtime.js
  // and lib/population-readthrough.js do this at load) and the lane registers the ops with no deps.
  populationOps.configureProviders({ readthrough: hubInstance, runtime: hubRuntime });
  populationOps.registerPopulationOps(hubBridge, {});
}

/** The box under test: the REAL read-through singleton, wired to the in-process link. */
function configureBox() {
  readthrough.configure({
    config: () => assignmentView(BOX_ID),
    identity: () => BOX_ID,
    pool: () => makePool([HUB_ID, BOX_ID, FORGED_ID]),
    machineRegistry: {
      listMachines: () => [
        // The observed cross-host shape: the hub's row is NOT probed reachable, and its address is not
        // dialable at all — which is exactly why the link must carry the read.
        rowFor(HUB_ID, [HUB_URL], { health: 'unknown' }),
        rowFor(BOX_ID, ['https://192.0.2.11:3456'], { health: 'reachable' }),
        rowFor(FORGED_ID, ['https://192.0.2.12:3456'], { health: 'reachable' }),
      ],
    },
    peerHeadersFor: () => ({ Authorization: `Bearer ${CURRENT_TOKEN}`, 'X-CTM-Sync-Peer': BOX_ID }),
    // A direct dial is a FAILURE here: the test asserts it is never attempted on the link path.
    fetch: async (url) => {
      directDials.push(String(url));
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    },
    isLoopbackRequest: () => true,
    linkClient: boxLinkClient(),
  });
}

/** ONE read through the box's real entry point. */
function boxRead(body = envelope(), options = {}) {
  return readthrough.handleRead(localCaller(), body, options);
}

/** ONE op run on the hub's real bridge, as the link delivers it. */
function hubOp(op, args, machineInstanceId = BOX_ID) {
  return hubBridge.runLocalOp(op, args, { machineInstanceId, callerSessionId: '', via: 'none' });
}

beforeEach(() => {
  readthrough._resetForTests();
  memdaCalls = [];
  memdaAnswer = null;
  linkCalls = [];
  directDials = [];
  decideCalls = 0;
  linkVerdict = null;
  configureHub();
  configureBox();
});

// ------------------------------------------------------------------------------------------------
// The two ops exist, tier 'none', machine-scoped.
// ------------------------------------------------------------------------------------------------

test('population.read / population.interest are registered tier none, machine-scoped, with no grant decision', async () => {
  const names = hubBridge.listOps();
  assert.ok(names.includes('population.read'), 'population.read is registered');
  assert.ok(names.includes('population.interest'), 'population.interest is registered');
  assert.throws(() => populationOps.registerPopulationOps(null, {}), /registerPopulationOps: hubBridge\.registerOp must be a function/);

  // A tier-'none' op never consults the access decider (like session.search): membership authorizes.
  const sent = await hubBridge.handleRequest(
    { machineInstanceId: BOX_ID, machineName: 'box-fixture', kind: 'control' },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-fixture-1', callerSessionId: '', op: 'population.read', args: envelope(), deadlineMs: 5000 },
    () => {},
  );
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.deepEqual(sent.result.result, HOME_MEMORY);
  assert.equal(decideCalls, 0, 'a tier-none op is authorized by membership, not by a grant');
});

test('registration deps override the installed handles (a host or a test wires its own)', async () => {
  // A second read-through whose home answers with a marker: registering it must be the one that serves.
  const marked = readthrough.createPopulationReadthrough({
    config: () => assignmentView(HUB_ID),
    identity: () => HUB_ID,
    pool: () => makePool([HUB_ID, BOX_ID]),
    machineRegistry: {
      listMachines: () => [
        rowFor(HUB_ID, [HUB_URL], { health: 'reachable' }),
        rowFor(BOX_ID, ['https://192.0.2.11:3456'], { health: 'unknown' }),
      ],
    },
    role: () => ({ configured: true, enabled: true, state: 'ready' }),
    responsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: HUB_ID, revision: 1, updatedAt: 1 } }),
    memda: { requestJson: async () => ({ status: 200, json: { ok: true, operation: 'memory.search', result: { marker: 'second-instance' } } }) },
  });
  populationOps.registerPopulationOps(hubBridge, { readthrough: marked });

  const outcome = await hubOp('population.read', envelope());
  assert.equal(outcome.result.ok, true);
  assert.deepEqual(outcome.result.result, { marker: 'second-instance' }, 'the REGISTERED instance served it');

  // …and without an installed handle and without a registration dep, the op refuses by name.
  populationOps._resetProvidersForTests();
  populationOps.registerPopulationOps(hubBridge, {});
  const unconfigured = await hubOp('population.read', envelope());
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.error.code, 'population_read_transport_unavailable');
});

test('a machine-scoped op needs no caller session, but a session-scoped op keeps caller_session_not_on_machine', async () => {
  const frames = [];
  const sessionScoped = await hubBridge.handleRequest(
    { machineInstanceId: BOX_ID, machineName: 'box-fixture', kind: 'control' },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-fixture-2', callerSessionId: '', op: 'ping', args: {}, deadlineMs: 5000 },
    (frame) => frames.push(frame),
  );
  assert.equal(sessionScoped.ok, false);
  assert.equal(sessionScoped.error.code, 'caller_session_not_on_machine', 'the pre-existing guard is unchanged');

  const machineScoped = await hubBridge.handleRequest(
    { machineInstanceId: BOX_ID, machineName: 'box-fixture', kind: 'control' },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-fixture-3', callerSessionId: '', op: 'population.interest', args: { v: 1, assignmentDigest: assignmentDigest(ASSIGNMENT), targetInstanceId: HUB_ID }, deadlineMs: 5000 },
    (frame) => frames.push(frame),
  );
  assert.equal(machineScoped.ok, true, JSON.stringify(machineScoped));
  assert.equal(machineScoped.result.ok, true, 'the hub admitted the interest the link carried');
  assert.deepEqual(machineScoped.result.ack.instanceId, HUB_ID);
  assert.deepEqual(hubRuntime.admittedPeerIds(), [BOX_ID]);

  // A link that names no machine identifies nobody — a machine-scoped op still refuses.
  const unnamed = await hubBridge.handleRequest(
    { machineInstanceId: '', kind: 'control' },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-fixture-4', callerSessionId: '', op: 'population.read', args: envelope(), deadlineMs: 5000 },
    () => {},
  );
  assert.equal(unnamed.ok, false);
  assert.equal(unnamed.error.code, 'bad_request');
});

// ------------------------------------------------------------------------------------------------
// A box with an unreachable direct URL reads through the link.
// ------------------------------------------------------------------------------------------------

test('the box reads over the link and gets the home answer, with NO direct dial', async () => {
  const result = await boxRead();
  assert.equal(result.status, 200, JSON.stringify(result.body));
  // The RAW home result is unchanged, and the provenance names the ACTUAL primary.
  assert.deepEqual(result.body.result, HOME_MEMORY);
  assert.equal(result.body.assignmentDigest, assignmentDigest(ASSIGNMENT));
  assert.deepEqual(result.body.provenance, { source: 'population-primary', instanceId: HUB_ID, coverage: 'shared-storage' });

  assert.equal(linkCalls.length, 1, 'exactly one frame on the link');
  assert.equal(linkCalls[0].op, 'population.read');
  assert.equal(linkCalls[0].machine, HUB_ID);
  assert.equal(linkCalls[0].callerSessionId, '', 'a population read carries no caller session');
  assert.deepEqual(linkCalls[0].args, envelope(), 'the read envelope travels unchanged');
  assert.deepEqual(directDials, [], 'the hub URL is never dialled');
  assert.equal(memdaCalls.length, 1, 'the home served it from its own co-located Memda');
  assert.equal(readthrough.pendingCount(), 0, 'the capacity is released');
});

test('without a link to the primary, the direct path is unchanged (and gated on a probed-reachable row)', async () => {
  // No linked hub at all: the pre-existing direct path runs — and its row is not probe-reachable, so
  // nothing is dialled and the read answers the existing named refusal.
  readthrough.configure({ linkClient: { listHubs: () => [], call: async () => ({ ok: false, error: { code: 'hub_unreachable', message: 'no hub control link' } }) } });
  const refused = await boxRead();
  assert.equal(refused.status, 503);
  assert.equal(refused.body.code, 'population_read_primary_missing');
  assert.deepEqual(directDials, [], 'a row recorded NOT reachable is not dialled');

  // A row the registry probed reachable IS dialled (the guard is about health, not about absence).
  let dialed = 0;
  readthrough.configure({
    machineRegistry: { listMachines: () => [rowFor(HUB_ID, [HUB_URL], { health: 'reachable' })] },
    fetch: async (url) => {
      dialed += 1;
      directDials.push(String(url));
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    },
  });
  const dialled = await boxRead();
  assert.equal(dialled.status, 503);
  assert.equal(dialed, 1, 'a probed-reachable row is still dialled exactly once');
});

// ------------------------------------------------------------------------------------------------
// The interest over the link yields a REAL admission on the hub.
// ------------------------------------------------------------------------------------------------

test('an interest sent over the link admits the box on the hub (real runtime, injected config)', async () => {
  let mono = 5000;
  const transport = runtimeModule.createInterestTransport({
    machineRow: (id) => (String(id) === HUB_ID ? rowFor(HUB_ID, [HUB_URL], { health: 'unknown' }) : null),
    peerHeadersFor: () => ({ Authorization: `Bearer ${CURRENT_TOKEN}` }),
    selfInstanceId: () => BOX_ID,
    linkClient: boxLinkClient(),
    // A direct dial is a failure: the constant body must travel on the link.
    fetch: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); },
    now: () => mono,
    wallNow: () => 1_700_000_000_000,
  });
  const boxRuntime = runtimeModule.createPopulationRuntime({
    configuration: () => ({ configured: true, assignment: ASSIGNMENT }),
    selfInstanceId: () => BOX_ID,
    poolId: () => POOL_ID,
    role: () => ({ configured: true, enabled: true, state: 'ready' }),
    machineRow: (id) => (String(id) === HUB_ID ? rowFor(HUB_ID, [HUB_URL], { health: 'unknown' }) : null),
    allowAmbient: () => true,
    now: () => mono,
    wallNow: () => 1_700_000_000_000,
    sendInterest: (targetId, body) => transport.sendInterest(targetId, body),
  });

  mono += 1;
  const round = await boxRuntime.tick();
  assert.equal(round.ok, true, JSON.stringify(round));
  assert.deepEqual(round.results, [{ targetId: HUB_ID, ok: true, code: 'ok' }], JSON.stringify(round.results));
  assert.equal(linkCalls.length, 1, 'one renewal, on the link');
  assert.equal(linkCalls[0].op, 'population.interest');
  assert.deepEqual(Object.keys(linkCalls[0].args).sort(), ['assignmentDigest', 'targetInstanceId', 'v']);
  assert.deepEqual(hubRuntime.admittedPeerIds(), [BOX_ID], 'the hub admitted the LINK-authenticated box');
  assert.equal(hubRuntime.isAdmittedPeer(BOX_ID), true);
});

test('a refused interest keeps its typed code (a non-coordinator hub refuses by name)', async () => {
  hubBridge._resetForTests();
  hubBridge.configure({ now: () => 1, selfIdentity: () => ({ instanceId: HUB_ID, displayName: 'hub-fixture' }), getMirrorSessionMachine: () => null, audit: () => {} });
  const nonCoordinator = runtimeModule.createPopulationRuntime({
    configuration: () => ({ configured: true, assignment: ASSIGNMENT }),
    selfInstanceId: () => HUB_ID,
    poolId: () => POOL_ID,
    role: () => ({ configured: true, enabled: true, state: 'draining' }),
    machineRow: (id) => (String(id) === BOX_ID ? { instanceId: BOX_ID, enabled: 1 } : null),
    allowAmbient: () => true,
    now: () => 1000,
    sendInterest: async () => ({ ok: false, code: 'population_transport_unavailable' }),
  });
  populationOps.registerPopulationOps(hubBridge, { readthrough: hubInstance, runtime: nonCoordinator });

  const refused = await hubOp('population.interest', { v: 1, assignmentDigest: assignmentDigest(ASSIGNMENT), targetInstanceId: HUB_ID });
  assert.equal(refused.ok, true, 'the hub ANSWERED — the refusal rides inside the result');
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.code, 'population_role_unavailable');
  assert.deepEqual(nonCoordinator.admittedPeerIds(), [], 'a refused interest admits nobody');
});

// ------------------------------------------------------------------------------------------------
// Every existing guard still refuses, with its own code, over the link.
// ------------------------------------------------------------------------------------------------

test('wrong digest, unknown peer, an operation outside the vocabulary and an oversize body keep their codes', async () => {
  const cases = [
    ['wrong digest', () => hubOp('population.read', envelope({ assignmentDigest: 'a'.repeat(64) })), 'population_read_assignment_mismatch'],
    ['wrong target', () => hubOp('population.read', envelope({ targetInstanceId: BOX_ID })), 'population_read_target_mismatch'],
    ['operation outside the closed vocabulary', () => hubOp('population.read', envelope({ operation: 'ask_memda' })), 'population_read_operation_not_allowed'],
    ['a forbidden envelope field', () => hubOp('population.read', { ...envelope(), actor: { machineInstanceId: FORGED_ID } }), 'population_read_forbidden_field'],
    ['an unknown peer', () => hubOp('population.read', envelope(), 'ctm-stranger-fixture-3456-000000'), 'population_read_source_unknown'],
    ['an oversize request (64 KiB bound)', () => hubOp('population.read', envelope({ payload: { query: 'x'.repeat(70 * 1024) } })), 'population_read_request_too_large'],
  ];
  for (const [label, run, code] of cases) {
    const outcome = await run();
    assert.equal(outcome.ok, true, `${label}: the hub answered rather than thrown`);
    assert.equal(outcome.result.ok, false, label);
    assert.equal(outcome.result.code, code, `${label}: ${JSON.stringify(outcome.result)}`);
  }
  assert.deepEqual(memdaCalls, [], 'nothing refused reached the home');
  assert.deepEqual(directDials, [], 'the box never dialled around a refusal');
});

test('a box whose home refuses publishes the SAME named refusal (no empty success)', async () => {
  memdaAnswer = () => ({ ok: false, code: 'population_read_home_unavailable', partial: true });
  const result = await boxRead();
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'population_read_home_unavailable');
  assert.equal(result.body.result, undefined, 'a refusal never carries a result');
  assert.equal(linkCalls.length, 1);
  assert.deepEqual(directDials, [], 'a home refusal is final — never a second transport');
});

// ------------------------------------------------------------------------------------------------
// Once the hub accepted the call, the read is never sent a second time.
// ------------------------------------------------------------------------------------------------

test('a link that accepted the call and then failed does NOT trigger a direct retry', async () => {
  const postDispatch = [
    ['a lost reply (the command may have run)', { ok: false, error: { code: 'outcome_unknown', message: 'the demand request was lost' } }],
    ['an op-level fault', { ok: false, error: { code: 'op_failed', message: 'kaboom' } }],
    ['an op refusal body', { ok: true, result: { ok: false, code: 'population_read_failed', partial: true } }],
  ];
  for (const [label, verdict] of postDispatch) {
    readthrough._resetForTests();
    configureHub();
    configureBox();
    linkCalls = [];
    directDials = [];
    linkVerdict = () => verdict;
    const result = await boxRead();
    assert.equal(result.body.ok, false, label);
    assert.equal(result.body.result, undefined, label);
    assert.equal(linkCalls.length, 1, `${label}: exactly one link frame`);
    assert.deepEqual(directDials, [], `${label}: a post-dispatch answer is final`);
  }
});

test('a PRE-dispatch link refusal (an older hub answering op_unknown) still falls back to the direct path', async () => {
  linkVerdict = () => ({ ok: false, error: { code: 'op_unknown', message: `unknown bridge op: population.read` } });
  readthrough.configure({
    machineRegistry: { listMachines: () => [rowFor(HUB_ID, [HUB_URL], { health: 'reachable' })] },
    fetch: async (url) => {
      directDials.push(String(url));
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    },
  });
  const result = await boxRead();
  assert.equal(linkCalls.length, 1);
  assert.equal(directDials.length, 1, 'nothing ran on the hub, so the direct path may still try');
  assert.equal(result.status, 503, JSON.stringify(result.body));
});

// ------------------------------------------------------------------------------------------------
// Identity is the link's, never the body's.
// ------------------------------------------------------------------------------------------------

test('caller identity comes from the link context even when args carries a forged instance id', async () => {
  // A forged identity inside the payload is refused by the closed envelope — it can never be adopted.
  const forgedInPayload = await hubOp('population.read', envelope({ payload: { query: 'Orion', instanceId: FORGED_ID } }));
  assert.equal(forgedInPayload.result.ok, false);
  assert.equal(forgedInPayload.result.code, 'population_read_forbidden_field');
  assert.equal(forgedInPayload.result.field, 'instanceId');

  // A forged id at the envelope TOP level is refused too (`ENVELOPE_FIELDS` is closed).
  const forgedTop = await hubOp('population.read', { ...envelope(), instanceId: FORGED_ID });
  assert.equal(forgedTop.result.code, 'population_read_forbidden_field');
  assert.equal(forgedTop.result.field, 'instanceId');

  // The identity that DOES decide is the link's: the same clean read is served for the link id...
  const served = await hubOp('population.read', envelope(), BOX_ID);
  assert.equal(served.result.ok, true, JSON.stringify(served.result));
  assert.deepEqual(served.result.result, HOME_MEMORY);

  // ...and the read is served for a DIFFERENT known member just the same, because the caller is
  // whoever the link says — the body has no vote in it.
  const servedForOther = await hubOp('population.read', envelope(), FORGED_ID);
  assert.equal(servedForOther.result.ok, true, JSON.stringify(servedForOther.result));

  // A FORGED id in the body cannot redirect it either: the closed envelope refuses the field first.
  const forgedRedirect = await hubOp('population.read', { ...envelope(), instanceId: BOX_ID }, FORGED_ID);
  assert.equal(forgedRedirect.result.ok, false);
  assert.equal(forgedRedirect.result.code, 'population_read_forbidden_field');
  assert.equal(forgedRedirect.result.field, 'instanceId');

  // ...and an identity this machine does not know is refused by name, whatever the body says: the
  // link decides the caller, and the callers it can name are exactly the pool's known, enabled rows.
  const strangerClean = await hubOp('population.read', envelope(), 'ctm-stranger-fixture-3456-000000');
  assert.equal(strangerClean.result.ok, false);
  assert.equal(strangerClean.result.code, 'population_read_source_unknown');
});

test('the box-side call never puts a caller identity on the frame it builds', async () => {
  await boxRead();
  assert.equal(linkCalls.length, 1);
  assert.equal(linkCalls[0].callerSessionId, '', 'no session');
  assert.deepEqual(Object.keys(linkCalls[0].args), Object.keys(envelope()), 'the frame args ARE the read envelope');
  // The identity the hub used is the one the OP was handed by the dispatcher, not anything in args.
  const direct = await hubOp('population.read', envelope());
  assert.equal(direct.result.ok, true);
});

// ------------------------------------------------------------------------------------------------
// The box-side link view (the same view the box client uses to choose a hub for session.search).
// ------------------------------------------------------------------------------------------------

test('the linked-hub view is the box client\'s own connected-hub list', () => {
  assert.deepEqual(populationOps.linkedHubIds({ linkClient: boxLinkClient() }), [HUB_ID]);
  assert.equal(populationOps.isLinkedHub(HUB_ID, { linkClient: boxLinkClient() }), true);
  assert.equal(populationOps.isLinkedHub(BOX_ID, { linkClient: boxLinkClient() }), false);
  assert.deepEqual(populationOps.linkedHubIds({ linkClient: { call: async () => null } }), [], 'no listHubs -> no linked hub');
  assert.deepEqual(populationOps.linkedHubIds({ linkClient: { listHubs: () => { throw new Error('down'); } } }), []);
});

test('a link verdict is "accepted" only when the hub could have run the op', () => {
  assert.equal(populationOps.linkCallAccepted({ ok: true, result: {} }), true);
  assert.equal(populationOps.linkCallAccepted({ ok: false, error: { code: 'outcome_unknown' } }), true, 'post-dispatch');
  assert.equal(populationOps.linkCallAccepted({ ok: false, error: { code: 'op_failed' } }), true, 'post-dispatch');
  for (const code of populationOps.LINK_PRE_DISPATCH_CODES) {
    assert.equal(populationOps.linkCallAccepted({ ok: false, error: { code } }), false, code);
  }
  assert.equal(populationOps.linkCallAccepted(null), false);
});

// ------------------------------------------------------------------------------------------------
// The MEMBER read
// op a fan-out leg runs on the member it names, and its relay twin.
// ------------------------------------------------------------------------------------------------

test('population.member_read is registered machine-scoped and tier none, and serves with the LINK identity', async () => {
  // (a) The dispatcher runs it with NO caller session (proof of `machineScoped`) and consults no access
  // decider (proof of tier `none`), and the identity it hands the op is the LINK's, never args'.
  const seen = [];
  populationOps.registerPopulationOps(hubBridge, {
    readthrough: {
      LINK_CALLER_TEMPLATE: readthrough.LINK_CALLER_TEMPLATE,
      handleMemberRead: async (req, body) => {
        seen.push({ req, body });
        return { status: 200, body: { ok: true, operation: 'memory.search', result: { results: [] }, servedBy: 'member', instanceId: FORGED_ID } };
      },
    },
  });
  const sent = await hubBridge.handleRequest(
    { machineInstanceId: BOX_ID, machineName: 'box-fixture', kind: 'control' },
    {
      type: 'hub-bridge-request',
      v: 1,
      rid: 'rid-fixture-member-read',
      callerSessionId: '',
      op: 'population.member_read',
      args: { v: 1, operation: 'memory.search', payload: { query: 'Orion', limit: 5 }, peerInstanceId: FORGED_ID },
      deadlineMs: 5000,
    },
    () => {},
  );
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(seen.length, 1, 'the op ran');
  assert.equal(seen[0].req.ctmAuth.peerInstanceId, BOX_ID, 'the LINK identity decides the caller');
  assert.equal(seen[0].req.ctmAuth.source, readthrough.LINK_PEER_SOURCE);
  assert.equal(seen[0].req.ctmAuth.isLoopback, false, 'a link caller never claims to be on-box');
  assert.equal(decideCalls, 0, 'tier none: membership authorizes, no grant decision');

  // (b) The PRODUCTION wiring serves a real member read from this machine's own co-located Memda.
  populationOps.registerPopulationOps(hubBridge, {});
  memdaCalls = [];
  const served = await hubOp('population.member_read', { v: 1, operation: 'memory.search', payload: { query: 'Orion launch plan', limit: 5 } });
  assert.equal(served.ok, true, JSON.stringify(served));
  assert.equal(served.result.ok, true, JSON.stringify(served.result));
  assert.equal(served.result.servedBy, 'member');
  assert.equal(served.result.instanceId, HUB_ID, 'the member names ITSELF, not the caller');
  assert.deepEqual(served.result.result, HOME_MEMORY);
  assert.equal(served.result.assignmentDigest, undefined, 'a member answer carries no home digest');
  assert.equal(served.result.home_position, null);
  assert.equal(memdaCalls.length, 1, 'served from the co-located Memda');

  // (c) The leg's own guards: a member read can never chain (no `scope` field) and never names an
  // operation outside the merged read set.
  const chained = await hubOp('population.member_read', { v: 1, operation: 'memory.search', payload: { query: 'x' }, scope: 'members' });
  assert.equal(chained.result.ok, false);
  assert.equal(chained.result.code, 'population_read_forbidden_field');
  assert.equal(chained.result.field, 'scope');

  const outside = await hubOp('population.member_read', { v: 1, operation: 'basic.tool', payload: { name: 'knowledge_query', args: {} } });
  assert.equal(outside.result.ok, false);
  assert.equal(outside.result.code, 'population_read_operation_not_allowed');

  const stranger = await hubOp('population.member_read', { v: 1, operation: 'memory.search', payload: { query: 'x' } }, 'ctm-stranger-fixture-3456-000000');
  assert.equal(stranger.result.ok, false);
  assert.equal(stranger.result.code, 'population_read_source_unknown');
});

test('relay.population.member_read is machine-scoped and tier none, and the pair veto refuses it like relay.exec', async () => {
  const { registerRelayOps } = require('../lib/hub-bridge-ops');
  const relayRows = [rowFor(HUB_ID, [HUB_URL], { health: 'reachable' }), rowFor(BOX_ID, ['https://192.0.2.11:3456']), rowFor(FORGED_ID, ['https://192.0.2.12:3456'])];
  // The target pair trust is `never`: the hub's own pair decision refuses BEFORE anything is forwarded.
  let forwards = 0;

  const frame = (op, args, callerSessionId = '') => ({
    type: 'hub-bridge-request', v: 1, rid: `rid-fixture-${op}`, callerSessionId, op, args, deadlineMs: 5000,
  });
  const link = { machineInstanceId: BOX_ID, machineName: 'box-fixture', kind: 'control' };
  // The session-mirror view a session-scoped op is checked against (relay.exec below); the member read
  // needs none, which is the whole point of its flag.
  const CALLER_SESSION = 'sess-fixture-1';
  configureHub({ getMirrorSessionMachine: (id) => (id === CALLER_SESSION ? { machineInstanceId: BOX_ID } : null) });
  registerRelayOps(hubBridge, {
    machineRows: () => relayRows,
    selfInstanceId: () => HUB_ID,
    access: { decideRelay: () => ({ allow: false, code: 'hub_bridge_denied' }) },
    forward: async () => { forwards += 1; return { ok: true, status: 200, text: '{"ok":true,"result":{}}' }; },
  });

  // machineScoped: the leg carries NO caller session, and the op still runs (the dispatcher's
  // caller-session guard is skipped for it alone).
  const before = decideCalls;
  const refused = await hubBridge.handleRequest(link, frame('relay.population.member_read', { target: FORGED_ID, args: { v: 1, operation: 'memory.search', payload: { query: 'Orion' } } }), () => {});
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error.code, 'hub_bridge_denied', 'the target pair policy vetoes it');
  assert.equal(refused.error.tier, 'none', 'tier none rides the refusal, like every relay op');
  assert.equal(decideCalls, before, 'tier none: the hub consults no local grant decision');
  assert.equal(forwards, 0, 'a refused pair decision forwards nothing');

  // The SAME refusal shape `relay.exec` produces under the same policy (tier `exec` is its only
  // difference) — and that op, being session-scoped, needs the caller session the leg above never had.
  const execRefused = await hubBridge.handleRequest(link, frame('relay.exec', { target: FORGED_ID, args: { command: 'true' } }, CALLER_SESSION), () => {});
  assert.equal(execRefused.ok, false, JSON.stringify(execRefused));
  assert.equal(execRefused.error.code, refused.error.code);
  assert.deepEqual(Object.keys(execRefused.error).sort(), Object.keys(refused.error).sort());
  assert.equal(execRefused.error.tier, 'exec');
  assert.equal(decideCalls, before + 1, 'a gated relay op DOES consult the local decision');

  // A session-scoped op on the SAME dispatcher keeps the pre-existing refusal (the skip is narrow).
  const sessionScoped = await hubBridge.handleRequest(link, frame('ping', {}), () => {});
  assert.equal(sessionScoped.ok, false);
  assert.equal(sessionScoped.error.code, 'caller_session_not_on_machine');

  // …and the op is a member of the closed relayable set, so the box lane will carry it.
  assert.ok(hubBridge.RELAYABLE_OPS.includes('population.member_read'));
  assert.deepEqual(hubBridge.MACHINE_SCOPED_RELAY_OPS, ['population.member_read', 'population.interest', 'population.directory_announce', 'population.directory_read',
    'group.push', 'group.digest', 'group.close_members', // + session-group replication
    'session_index.transfer']); // + session-index transfer
});
