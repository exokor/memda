'use strict';

// THE DEFECT THIS FILE PINS. A member's interest round (lib/population-runtime.js `_runRound`)
// dials every root that is not itself, and the TRANSPORT used the hub-bridge CONTROL link only when the root IS the
// linked hub (`populationLink.isLinkedHub`, ~:1082). Every other root was dialled at its raw DB row URL — and for a
// root the member can reach only THROUGH the hub that row is the HUB's ssh forward (`http://<hub>.localhost:<port>`,
// copied out of the hub's roster), which is served on the hub and on no other machine. `fetch` therefore rejected on
// loopback, `_classifyFetchError` names it `population_transport_failed`, so the round records that code
// on every tick and a coordinator switch stalls at `members_reaching_target` because the target never admits the member.
//
// THE FIX THIS FILE PINS.
//   1. `population.interest` is RELAYABLE — lib/hub-bridge.js RELAYABLE_OPS + MACHINE_SCOPED_RELAY_OPS,
//      lib/hub-bridge-ops.js `relay.population.interest` (tier `none`, machine-scoped).
//   2. The interest transport keeps the direct dial FIRST and, on a TRANSPORT-class refusal with a linked hub,
//      sends the SAME constant body as `relay.population.interest` one hop through it (lib/hub-bridge-population-ops.js `callRelayed`).
//   3. The hub forwards it to the target's `POST /api/hub-bridge/relay` (`handleRelay`), which runs it THERE
//      with the ORIGINAL caller's machine id (`createRelayOp`), so `acceptInterest` admits the MEMBER, never the hub.
//
// WHY ONE ROOT: hub dispatcher and target route resolve the SAME in-process op (one machine), so the ROUND
// runs with a single non-hub root and the hub half (relay -> forward -> route -> admit CALLER) is pinned directly.
//
// THE LANE IS IN-PROCESS, THE CODE IS NOT: the link client, hub dispatcher, target route and op are all
// REAL; only the socket, the HTTP hop and co-located state are fakes (no port opened, no name resolved).

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const runtimeModule = require('../lib/population-runtime');
// The in-process relay fixtures (the proven pool principal + the coordinator require.cache stub). The
// module loads lib/peer-identity, the registration that makes `handleRelay`'s
// `isPoolCoordinator` answer truthfully — see tests/helpers/peer-proof-fixture.js.
const { poolRelayAuth, withCoordinator } = require('./helpers/peer-proof-fixture');
// This process plays BOTH hub and target, so the target's own relay route must present the
// TARGET's identity for its call — the one shared seam (tests/helpers/relay-target-identity.js).
const { targetAwareSelfIdentity, asRelayTarget } = require('./helpers/relay-target-identity');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeOps = require('../lib/hub-bridge-ops');
const hubBridgeApi = require('../lib/api/hub-bridge');
const populationOps = require('../lib/hub-bridge-population-ops');
// The directory pair — the core (box side) and the demand-only API surface (the
// receiver the hub-bridge op calls).
const directoryModule = require('../lib/population-directory');
const directoryApi = require('../lib/api/population-directory');

// Neutral fixture identities only: the pre-commit privacy scan rejects real machine names and IPs.
const HUB_ID = 'ctm-hub-fixture-3456-abc123';
const MEMBER_ID = 'ctm-member-fixture-3456-def456';
const TARGET_ID = 'ctm-target-fixture-3456-ghi789';
const POOL_ID = 'pool-fixture-interest-relay';
// RFC 5737 TEST-NET-1: documentation addresses that can never be dialled.
const HUB_URL = 'https://192.0.2.10:3456';
const MEMBER_URL = 'https://192.0.2.11:3456';
// The HUB's ssh forward, copied into the member's registry row for a root it cannot dial: the name is
// rewritten to loopback by lib/loopback-dial.js and nothing on the MEMBER serves it.
const FORWARD_URL = 'http://hub-fixture.localhost:3556';
const CURRENT_TOKEN = 'ctmpool1_poolsecret.current';

// ONE root — the non-hub one. `coordinatorIds` names the target; the linked hub is HUB_ID.
const ASSIGNMENT = Object.freeze({
  poolId: POOL_ID,
  authorityId: 'owner-fixture-1',
  revision: 7,
  coordinatorIds: [TARGET_ID],
});

let mono = 0;
let directDials = []; // every DIRECT dial the box attempted
let linkCalls = []; // every frame the box put on the CONTROL link
let forwarded = []; // every request the hub's peer leg carried
let relayBodies = []; // every body the TARGET's own relay route received
let targetRuntime = null; // the target's REAL admission runtime (injected config only)

function rowFor(id, url, extra = {}) {
  return { instanceId: id, displayName: id, enabled: 1, url, urls: [url], ...extra };
}

/** readCappedBody iterates `response.body`, so the fake answer is an async-iterable of bytes. */
function jsonResponse(payload, status = 200) {
  return { status, body: [Buffer.from(JSON.stringify(payload), 'utf8')] };
}

function refusalError(error) {
  return Object.assign(new Error('connection refused'), { code: error || 'ECONNREFUSED' });
}

/* ------------------------------------------------------------------------------------------------
 * The hub half: the REAL dispatcher, the REAL relay op, the REAL target route, the REAL op.
 * ---------------------------------------------------------------------------------------------- */

/** The TARGET's own relay route, driven through the REAL handler with per-call req/res fakes. The
 *  caller is proved exactly as production proves it: the hub that forwarded the frame presents its own
 *  pool principal (`poolRelayAuth`), and the hub is pinned as this machine's coordinator
 *  (`withCoordinator`) — `relay_actor_untrusted` otherwise. */
async function targetRelayRoute(body) {
  relayBodies.push(body);
  let seen = null;
  // This route runs on the TARGET, so present the target's identity while the pin checks the frame.
  await asRelayTarget(body, () => withCoordinator(HUB_ID, () => hubBridgeApi.handleRelay(
    { method: 'POST', __body: body, ctmAuth: poolRelayAuth(HUB_ID) },
    { __capture: (status, payload) => { seen = { status, payload }; } },
  )), TARGET_ID);
  const answer = seen || { status: 500, payload: { ok: false, error: { code: 'op_failed' } } };
  return { ok: true, status: answer.status, text: JSON.stringify(answer.payload) };
}

/** The peer HTTP leg the hub forwards on (lib/remote-machine-proxy.js in production). */
async function peerLeg(request) {
  forwarded.push(request);
  return targetRelayRoute(JSON.parse(request.body));
}

/** The target's own admission path, wired the way server/init/13.js wires it. */
function setupTargetRuntime() {
  targetRuntime = runtimeModule.createPopulationRuntime({
    configuration: () => ({ configured: true, assignment: ASSIGNMENT }),
    selfInstanceId: () => TARGET_ID,
    poolId: () => POOL_ID,
    role: () => ({ configured: true, enabled: true, state: 'ready' }),
    machineRow: (id) => (String(id) === MEMBER_ID ? rowFor(MEMBER_ID, MEMBER_URL) : null),
    allowAmbient: () => true,
    now: () => mono,
    wallNow: () => 1_700_000_000_000,
    sendInterest: async () => ({ ok: false, code: 'population_transport_unavailable' }),
  });
}

/** The hub: the real lane, the real relay ops, the real population ops, the real target route. */
function setupHub() {
  populationOps._resetProvidersForTests();
  populationOps.configureProviders({ runtime: targetRuntime });
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: targetAwareSelfIdentity({ instanceId: HUB_ID, displayName: 'hub-fixture' }),
    getMirrorSessionMachine: () => null,
    decide: () => ({ allow: true, via: 'trust' }),
    audit: () => {},
    now: () => 1_700_000_000_000,
  });
  const deps = {
    machineRows: () => [rowFor(HUB_ID, HUB_URL), rowFor(TARGET_ID, FORWARD_URL)],
    selfInstanceId: () => HUB_ID,
    access: { decideRelay: () => ({ allow: true, via: 'trust' }) },
    forward: peerLeg,
    runLocalOp: (op, args, ctx) => hubBridge.runLocalOp(op, args, ctx),
  };
  hubBridgeOps.registerRelayOps(hubBridge, deps);
  // The two DIRECTORY relay forms, registered from the SAME production factory the production
  // hub uses (`createRelayOp`) — see the note at the bottom of this file: the production lines
  // belong in lib/hub-bridge-ops.js `registerRelayOps` (NOT owned here) and are
  // reported rather than made, so this file pins the lane itself meanwhile.
  for (const inner of ['population.directory_announce', 'population.directory_read']) {
    hubBridge.registerOp(`relay.${inner}`, { ...hubBridgeOps.createRelayOp(inner, 'none', deps), machineScoped: true });
  }
  hubBridgeApi.configure({
    readJsonRequestBody: async (req) => (req && req.__body) || {},
    sendJsonResponse: (res, status, payload) => {
      if (res && typeof res.__capture === 'function') res.__capture(status, payload);
    },
    access: { trustFor: () => 'ask' },
  });
}

/* ------------------------------------------------------------------------------------------------
 * The box half: a REAL frame on the real hub dispatcher, from the member's own CONTROL link.
 * ---------------------------------------------------------------------------------------------- */

function boxLinkClient() {
  return {
    listHubs: () => [{ hubInstanceId: HUB_ID, hubDisplayName: 'hub-fixture' }],
    call: (request) => new Promise((resolve) => {
      linkCalls.push({ ...request });
      const frame = {
        type: 'hub-bridge-request',
        v: hubBridge.BRIDGE_VERSION,
        rid: `interest-relay-${linkCalls.length}`,
        callerSessionId: String(request.callerSessionId || ''),
        op: String(request.op || ''),
        args: request.args === undefined ? {} : request.args,
        deadlineMs: 15000,
      };
      void hubBridge.handleRequest(
        { machineInstanceId: MEMBER_ID, machineName: 'member-fixture', kind: 'control' },
        frame,
        (reply) => {
          resolve(reply && reply.ok === true
            ? { ok: true, result: reply.result }
            : { ok: false, error: (reply && reply.error) || { code: 'op_failed' } });
        },
      );
    }),
  };
}

/** The member's interest transport. By default the DIRECT dial is the dead row. */
function boxTransport(overrides = {}) {
  return runtimeModule.createInterestTransport({
    machineRow: (id) => (String(id) === TARGET_ID ? rowFor(TARGET_ID, FORWARD_URL) : null),
    peerHeadersFor: () => ({ Authorization: `Bearer ${CURRENT_TOKEN}`, 'X-CTM-Sync-Peer': MEMBER_ID }),
    selfInstanceId: () => MEMBER_ID,
    fetch: async (url) => {
      directDials.push(String(url));
      throw refusalError();
    },
    linkClient: boxLinkClient(),
    now: () => mono,
    wallNow: () => 1_700_000_000_000,
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
    ...overrides,
  });
}

/** The member's runtime, wired to the transport under test exactly as server/init/13.js wires it. */
function memberRuntime(transport) {
  return runtimeModule.createPopulationRuntime({
    configuration: () => ({ configured: true, assignment: ASSIGNMENT }),
    selfInstanceId: () => MEMBER_ID,
    poolId: () => POOL_ID,
    role: () => ({ configured: false, enabled: false, state: 'box' }),
    machineRow: (id) => (String(id) === TARGET_ID ? rowFor(TARGET_ID, FORWARD_URL) : null),
    allowAmbient: () => true,
    now: () => mono,
    wallNow: () => 1_700_000_000_000,
    sendInterest: (targetId, body, options) => transport.sendInterest(targetId, body, options),
  });
}

beforeEach(() => {
  mono = 5000;
  directDials = [];
  linkCalls = [];
  forwarded = [];
  relayBodies = [];
  targetRuntime = null;
  setupTargetRuntime();
  setupHub();
});

/* ================================================================================================
 * (a) a non-hub root whose direct dial is refused is reached through the relay, and the attempt is ok
 * ============================================================================================== */

test('a non-hub root whose direct dial rejects gets the interest through the relay (attempt ok)', async () => {
  const transport = boxTransport();
  const runtime = memberRuntime(transport);

  mono += 1;
  const round = await runtime.tick();

  assert.equal(round.ok, true, JSON.stringify(round));
  assert.deepEqual(round.results, [{ targetId: TARGET_ID, ok: true, code: 'ok' }], JSON.stringify(round.results));
  // The direct dial ran FIRST, at the row's own loopback-rewritten address ...
  assert.equal(directDials.length, 1, `one direct dial, got ${JSON.stringify(directDials)}`);
  assert.equal(directDials[0], `http://127.0.0.1:3556${runtimeModule.INTEREST_PATH}`);
  // ... and then the SAME constant body went out as relay.population.interest, one hop through the hub.
  assert.equal(linkCalls.length, 1, `one relay frame, got ${JSON.stringify(linkCalls)}`);
  assert.equal(linkCalls[0].op, 'relay.population.interest');
  assert.equal(linkCalls[0].machine, HUB_ID);
  assert.equal(linkCalls[0].callerSessionId, '', 'a machine-scoped op carries no caller session');
  assert.deepEqual(Object.keys(linkCalls[0].args).sort(), ['args', 'target']);
  assert.equal(linkCalls[0].args.target, TARGET_ID);
  assert.deepEqual(
    Object.keys(linkCalls[0].args.args).sort(),
    ['assignmentDigest', 'targetInstanceId', 'v'],
    'the relay carries the SAME constant three-field body',
  );
  // The hub put the interest on the TARGET's own relay route, naming the ORIGINAL caller.
  assert.equal(forwarded.length, 1, 'the hub forwarded once');
  const relayed = JSON.parse(forwarded[0].body);
  assert.equal(relayed.op, 'population.interest');
  assert.equal(relayed.actor.machineInstanceId, MEMBER_ID, 'the CALLER is relayed, never the hub');
  assert.equal(relayed.via.hubInstanceId, HUB_ID);
  assert.equal(relayBodies.length, 1, "the target's own relay route ran");
  // ... and the TARGET admitted the MEMBER.
  assert.deepEqual(targetRuntime.admittedPeerIds(), [MEMBER_ID]);
  assert.equal(targetRuntime.isAdmittedPeer(HUB_ID), false, 'the hub is not the caller');
});

test('the relay is consulted only for a TRANSPORT-class refusal, never for a typed answer', async () => {
  // The target refuses the interest by name (its own typed code): that answer is FINAL and is what the
  // round reports — an interest is never renewed twice in one round.
  populationOps.configureProviders({
    runtime: {
      acceptInterest: () => ({ ok: false, code: 'population_assignment_mismatch', status: 409 }),
    },
  });
  const transport = boxTransport();
  const runtime = memberRuntime(transport);

  mono += 1;
  const round = await runtime.tick();

  assert.deepEqual(
    round.results,
    [{ targetId: TARGET_ID, ok: false, code: 'population_assignment_mismatch' }],
    JSON.stringify(round.results),
  );
  assert.equal(linkCalls.length, 1, 'the relay carried a POST-DISPATCH answer: it is not retried');
});

/* ================================================================================================
 * (b) the relayed op on the target admits the CALLER id (the hub's id never becomes the caller)
 * ============================================================================================== */

test('relay.population.interest runs population.interest on the target with the CALLER machine id', async () => {
  const body = {
    v: runtimeModule.INTEREST_VERSION,
    assignmentDigest: require('../lib/population-contract').assignmentDigest(ASSIGNMENT),
    targetInstanceId: TARGET_ID,
  };
  // The hub receives the box's frame on the CONTROL link (no caller session) and runs the relay op.
  const reply = await hubBridge.runLocalOp(
    'relay.population.interest',
    { target: TARGET_ID, args: body },
    { machineInstanceId: MEMBER_ID, callerSessionId: '', via: 'none' },
  );

  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.result.ok, true, JSON.stringify(reply.result));
  assert.equal(reply.result.ack.instanceId, TARGET_ID, 'the TARGET answered');
  assert.equal(reply.result.ack.assignmentDigest, body.assignmentDigest);
  assert.equal(reply.result.ack.leaseMs, runtimeModule.LEASE_MS);
  assert.equal(relayBodies.length, 1);
  assert.equal(relayBodies[0].actor.machineInstanceId, MEMBER_ID);
  assert.deepEqual(targetRuntime.admittedPeerIds(), [MEMBER_ID]);
});

test('the relay op is reachable through the REAL dispatcher as a MACHINE-SCOPED op (no caller session)', async () => {
  const body = {
    v: runtimeModule.INTEREST_VERSION,
    assignmentDigest: require('../lib/population-contract').assignmentDigest(ASSIGNMENT),
    targetInstanceId: TARGET_ID,
  };
  // The dispatcher a box's frame actually reaches: a valid frame, an EMPTY caller session, a
  // machine-scoped op — which is exactly the guard `machineScoped: true` exists for.
  const frame = await hubBridge.handleRequest(
    { machineInstanceId: MEMBER_ID, machineName: 'member-fixture', kind: 'control' },
    {
      type: 'hub-bridge-request',
      v: hubBridge.BRIDGE_VERSION,
      rid: 'ac-b2-frame',
      callerSessionId: '',
      op: 'relay.population.interest',
      args: { target: TARGET_ID, args: body },
      deadlineMs: 15000,
    },
    () => {},
  );

  assert.equal(frame.ok, true, JSON.stringify(frame));
  assert.equal(frame.result.ack.instanceId, TARGET_ID);
  assert.deepEqual(targetRuntime.admittedPeerIds(), [MEMBER_ID]);
});

/* ================================================================================================
 * (c) a direct dial that SUCCEEDS never touches the relay
 * ============================================================================================== */

test('a direct dial that succeeds never touches the relay', async () => {
  const digest = require('../lib/population-contract').assignmentDigest(ASSIGNMENT);
  const transport = boxTransport({
    fetch: async (url) => {
      directDials.push(String(url));
      return jsonResponse({
        ok: true,
        v: runtimeModule.INTEREST_VERSION,
        instanceId: TARGET_ID,
        assignmentDigest: digest,
        leaseMs: runtimeModule.LEASE_MS,
      });
    },
  });
  const runtime = memberRuntime(transport);

  mono += 1;
  const round = await runtime.tick();

  assert.deepEqual(round.results, [{ targetId: TARGET_ID, ok: true, code: 'ok' }], JSON.stringify(round.results));
  assert.equal(directDials.length, 1, 'the direct dial ran');
  assert.equal(linkCalls.length, 0, 'a successful direct dial never climbs the hub');
  assert.equal(forwarded.length, 0);
  assert.deepEqual(targetRuntime.admittedPeerIds(), [], 'the target was never asked');
});

/* ================================================================================================
 * (d) the op is in the closed relayable sets (the meta census)
 * ============================================================================================== */

test("'population.interest' is in RELAYABLE_OPS and MACHINE_SCOPED_RELAY_OPS, and registered", () => {
  assert.ok(hubBridge.RELAYABLE_OPS.includes('population.interest'), `RELAYABLE_OPS=${hubBridge.RELAYABLE_OPS.join(', ')}`);
  assert.ok(hubBridge.MACHINE_SCOPED_RELAY_OPS.includes('population.interest'), `MACHINE_SCOPED_RELAY_OPS=${hubBridge.MACHINE_SCOPED_RELAY_OPS.join(', ')}`);
  assert.ok(hubBridge.listOps().includes('relay.population.interest'), 'the relay op is registered');
});

/* ================================================================================================
 * (e) the attempt log carries a per-target
 *     `consecutiveFailures` streak — the fact the Machines card renders (a reachable row whose
 *     coordinator lane keeps failing). Reset to 0 on an ok, +1 on every failure.
 * ============================================================================================== */

test('lastAttempts.consecutiveFailures resets on ok and increments on each failure', async () => {
  const self = 'ctm-streak-self-fixture-3456';
  const target = 'ctm-streak-target-fixture-3456';
  const assignment = { poolId: 'pool-fixture-streak', authorityId: 'owner-fixture-1', revision: 1, coordinatorIds: [self, target] };
  let mono = 5000;
  let outcome = { ok: false, code: 'population_transport_failed' };
  const runtime = runtimeModule.createPopulationRuntime({
    configuration: () => ({ configured: true, assignment }),
    selfInstanceId: () => self,
    poolId: () => 'pool-fixture-streak',
    machineRow: (id) => (String(id) === target ? rowFor(target, 'https://192.0.2.12:3456') : null),
    allowAmbient: () => true,
    now: () => mono,
    wallNow: () => 1_700_000_000_000,
    sendInterest: async () => outcome,
  });
  // One round per call, always past the 30 s rate window, read off THIS runtime's own snapshot.
  const lastAttempt = async () => {
    mono += runtimeModule.ROUND_INTERVAL_MS;
    await runtime.tick();
    const attempts = runtime.snapshot().lastAttempts;
    return attempts[attempts.length - 1];
  };
  assert.equal((await lastAttempt()).consecutiveFailures, 1, 'the first failure opens the streak at 1');
  assert.equal((await lastAttempt()).consecutiveFailures, 2);
  assert.equal((await lastAttempt()).consecutiveFailures, 3);
  // An ok resets the streak to 0 ...
  outcome = {
    ok: true,
    ack: {
      ok: true, v: runtimeModule.INTEREST_VERSION, instanceId: target,
      assignmentDigest: runtime.snapshot().assignmentDigest, leaseMs: runtimeModule.LEASE_MS,
    },
  };
  const recovered = await lastAttempt();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.consecutiveFailures, 0, 'an ok resets the streak');
  // ... and the next failure opens a fresh streak at 1, not 4.
  outcome = { ok: false, code: 'population_transport_failed' };
  const again = await lastAttempt();
  assert.equal(again.ok, false);
  assert.equal(again.consecutiveFailures, 1, 'the streak counts from the last ok');
});

/* ================================================================================================
 * The relayed directory lane.
 *
 * THE DEFECT THIS PINS. `announceToPrimary` / `relayToStandby` and the directory read dialled exactly
 * ONE address: `pinnedRootBase(target)` — this machine's own registered ROW for the target. For a
 * member whose row for its coordinator is the HUB's ssh forward (`http://<hub>.localhost:<port>`,
 * copied out of the hub's roster) nothing on the member serves it: the dial is a loopback connection
 * refusal, named `directory_transport_failed`, so the row is dead for this purpose forever and NOTHING
 * reaches the primary. A member with no dialable row at all was refused `directory_unavailable`
 * without a single dial.
 *
 * THE FIX THIS FILE PINS.
 *   1. `population.directory_announce` / `population.directory_read` are RELAYABLE and MACHINE-SCOPED
 *      (lib/hub-bridge.js), and the two ops are registered on the lane (lib/hub-bridge-population-ops.js).
 *   2. The announcement and the read keep the DIRECT dial FIRST and, on a TRANSPORT-class refusal with
 *      a linked hub, send the SAME bounded body as `relay.population.directory_*` one hop through that
 *      hub (lib/population-directory.js `_announceOverLadder` / `_readPageOverLadder`).
 *   3. The hub forwards it to the resolved target's own `POST /api/hub-bridge/relay`
 *      (lib/api/hub-bridge.js `handleRelay`), which runs the op THERE with the ORIGINAL caller's
 *      machine id (`createRelayOp` forwards `actor.machineInstanceId`) — so the target's receiver
 *      (`lib/api/population-directory.js` `receiveMemberAnnouncement`) admits the MEMBER, never the hub.
 *   4. the relayed receiver requires the row it carries to name the SENDING machine
 *      (`requireOwnId`), so a hub — or anyone holding a link — can never write a third party's row
 *      under the caller's identity.
 *
 * THE ONE PRODUCTION LINE THIS FILE CANNOT ADD. `lib/hub-bridge-ops.js` `registerRelayOps` is the file
 * that registers every `relay.*` form, and it is NOT owned by this change: it needs the two
 * lines beside `relay.population.interest` (~:1420)
 *   hubBridge.registerOp('relay.population.directory_announce', { ...createRelayOp('population.directory_announce', 'none', deps), machineScoped: true });
 *   hubBridge.registerOp('relay.population.directory_read', { ...createRelayOp('population.directory_read', 'none', deps), machineScoped: true });
 * Without them the hub dispatcher answers `op_unknown` (a LINK_PRE_DISPATCH code), the ladder degrades
 * silently and the target's relay route answers `relay_op_not_allowed`. `setupHub` above therefore
 * registers the two forms itself, from the SAME production factory, so the lane is pinned end to end
 * here; the production addition is reported, not made.
 *
 * THE LANE IS IN-PROCESS, THE CODE IS NOT. The box's link client puts a REAL frame on the REAL hub
 * dispatcher; the hub's peer leg drives the REAL target route; the target's receiver is the REAL api
 * surface over the REAL core validation/apply; the box's ladder is the REAL core module. Only the
 * socket, the HTTP hop and the row store are fakes.
 * ============================================================================================== */

// Neutral fixture identities only (the pre-commit privacy scan rejects real machine names and IPs).
const OTHER_MEMBER_ID = 'ctm-other-fixture-3456-jkl012';
const OTHER_MEMBER_URL = 'https://192.0.2.13:3456';
const DIRECTORY_ASSIGNMENT = Object.freeze({
  poolId: POOL_ID,
  authorityId: 'owner-fixture-1',
  revision: 3,
  coordinatorIds: [TARGET_ID],
});

/** The member's pool store — the api receiver reads `isMember`/`rosterVersion`, the write bumps it. */
function directoryPool() {
  const state = { members: [TARGET_ID, MEMBER_ID, OTHER_MEMBER_ID], revision: 3 };
  return {
    state,
    hasPool: () => true,
    poolId: () => POOL_ID,
    isMember: (id) => state.members.includes(String(id)),
    members: () => [...state.members],
    addMember: async (id) => {
      const wanted = String(id);
      if (wanted && !state.members.includes(wanted)) state.members.push(wanted);
      return [...state.members];
    },
    rosterVersion: () => ({ revision: state.revision, updatedAt: 10, by: TARGET_ID }),
    bumpRoster: async () => { state.revision += 1; return { revision: state.revision, updatedAt: 10, by: TARGET_ID }; },
    isCurrent: (bearer) => bearer === CURRENT_TOKEN,
    token: () => CURRENT_TOKEN,
  };
}

/** A dead row: the loopback-rewritten address, where nothing on this machine listens. */
async function deadRowFetch(url) {
  directDials.push(String(url));
  throw refusalError();
}

/** A fetch Response as `requestJson` reads one: `res.text()` (no stream body) carrying the payload. */
function fetchJsonResponse(payload, status = 200) {
  return {
    ok: status === 200,
    status,
    headers: { get: () => '' },
    body: null,
    text: async () => JSON.stringify(payload),
  };
}

/**
 * The TARGET half + the BOX's ladder wiring for one case. `targetUrl` is the target's row AS THIS
 * MACHINE HOLDS IT: the hub's ssh forward in the defect case (nothing listens there), a real dial url
 * in the "direct row works" case.
 */
function setupDirectory({ targetUrl, fetch }) {
  directoryApi._resetForTests(); // also resets the core module's own deps
  const rows = [
    rowFor(TARGET_ID, targetUrl),
    // This machine holds the member as a ROW, but a STALE one (the hub's forward, as the defect
    // state has it) — so the announcement's own address facts are a material change, not a replay.
    rowFor(MEMBER_ID, FORWARD_URL),
    rowFor(OTHER_MEMBER_ID, OTHER_MEMBER_URL),
  ];
  const pool = directoryPool();
  const upserts = [];
  directoryApi.configure({
    pool,
    db: {
      upsertMachineRow: async (row) => {
        upserts.push(row);
        const found = rows.find((entry) => entry.instanceId === row.instanceId);
        if (found) {
          found.displayName = row.displayName;
          found.url = row.url;
          found.urls = [...row.urls];
        } else {
          rows.push({ instanceId: row.instanceId, displayName: row.displayName, url: row.url, urls: [...row.urls], enabled: 1 });
        }
        return 1;
      },
    },
    registry: { noteRegistryChanged() {} },
    peerHeaders: () => ({ Authorization: `Bearer ${CURRENT_TOKEN}`, 'X-CTM-Sync-Peer': TARGET_ID }),
    selfMember: () => ({ instanceId: TARGET_ID, urls: [MEMBER_URL] }),
  });
  directoryModule.configure({
    configuration: () => ({ configured: true, revision: 3, assignment: DIRECTORY_ASSIGNMENT, updatedAt: 1 }),
    listRows: () => rows,
    isPoolMember: () => true,
    selfInstanceId: () => TARGET_ID,
    fetchImpl: fetch,
  });
  // The box half: the SAME link client production installs (lib/population-readthrough.js) and the
  // receiver the ops call. `_resetProvidersForTests()` above cleared both.
  populationOps.configureProviders({ directory: directoryApi, linkClient: boxLinkClient() });
  return { rows, pool, upserts };
}

/** The member's own row, as it announces itself. */
function memberRow() {
  return { instanceId: MEMBER_ID, urls: [MEMBER_URL], displayName: MEMBER_ID };
}

test('an announcement to a primary whose row here is the hub ssh forward reaches it through the relay', async () => {
  const { rows, upserts } = setupDirectory({ targetUrl: FORWARD_URL, fetch: deadRowFetch });

  const result = await directoryModule.announceToPrimary({
    assignment: DIRECTORY_ASSIGNMENT,
    member: memberRow(),
    headers: {},
  });

  // The direct dial ran FIRST, at the row's own loopback-rewritten address, where nothing listens ...
  assert.deepEqual(
    directDials,
    [`http://127.0.0.1:3556${directoryModule.DIRECTORY_MEMBER_PATH}`],
    `one direct dial, got ${JSON.stringify(directDials)}`,
  );
  // ... and then the SAME body went out as relay.population.directory_announce, one hop through the hub.
  assert.equal(linkCalls.length, 1, `one relay frame, got ${JSON.stringify(linkCalls)}`);
  assert.equal(linkCalls[0].op, 'relay.population.directory_announce');
  assert.equal(linkCalls[0].machine, HUB_ID);
  assert.equal(linkCalls[0].callerSessionId, '', 'a machine-scoped op carries no caller session');
  assert.deepEqual(Object.keys(linkCalls[0].args).sort(), ['args', 'target']);
  assert.equal(linkCalls[0].args.target, TARGET_ID);
  assert.equal(linkCalls[0].args.args.member.instanceId, MEMBER_ID);
  // The hub put it on the TARGET's own relay route, naming the ORIGINAL caller.
  assert.equal(forwarded.length, 1, 'the hub forwarded once');
  const relayed = JSON.parse(forwarded[0].body);
  assert.equal(relayed.op, 'population.directory_announce');
  assert.equal(relayed.actor.machineInstanceId, MEMBER_ID, 'the CALLER is relayed, never the hub');
  assert.equal(relayed.via.hubInstanceId, HUB_ID);
  // ... and the TARGET stored exactly that row and answered ok.
  assert.equal(result.state, 'ok', JSON.stringify(result));
  assert.equal(result.code, 'directory_member_applied');
  assert.equal(result.sent, 1);
  assert.deepEqual(upserts.map((row) => row.instanceId), [MEMBER_ID]);
  assert.equal(rows.find((row) => row.instanceId === MEMBER_ID).url, MEMBER_URL);
});

test('(read): the directory read climbs the same ladder, and its own tag answers 304 with no rows', async () => {
  setupDirectory({ targetUrl: FORWARD_URL, fetch: deadRowFetch });

  const read = await directoryModule.readDirectory({ ifNoneMatch: '' });

  assert.equal(read.status, 200, JSON.stringify(read));
  assert.deepEqual(
    read.rows.map((row) => row.instanceId).sort(),
    [MEMBER_ID, OTHER_MEMBER_ID, TARGET_ID].sort(),
    JSON.stringify(read.rows),
  );
  assert.ok(read.etag, 'the page carries the target’s own tag');
  assert.equal(linkCalls.length, 1, 'the direct dial was refused, so the read climbed the hub');
  assert.equal(linkCalls[0].op, 'relay.population.directory_read');
  assert.equal(linkCalls[0].machine, HUB_ID);
  assert.deepEqual(Object.keys(linkCalls[0].args.args).sort(), ['after', 'ifNoneMatch', 'limit']);
  assert.equal(linkCalls[0].args.target, TARGET_ID);

  // The SAME tag on a second read is the target's own `304` — no row is enumerated to learn it.
  const unchanged = await directoryModule.readDirectory({ ifNoneMatch: read.etag });
  assert.equal(unchanged.status, 304, JSON.stringify(unchanged));
  assert.deepEqual(unchanged.rows, [], 'a 304 carries no rows');
  assert.equal(unchanged.etag, read.etag);
});

test('a live direct row is dialled in place — the relay is never consulted', async () => {
  const directUrl = 'https://192.0.2.20:3456';
  setupDirectory({
    targetUrl: directUrl,
    fetch: async (url) => {
      directDials.push(String(url));
      return fetchJsonResponse({ ok: true, code: 'directory_member_applied', directoryState: { state: 'ok' } });
    },
  });

  const result = await directoryModule.announceToPrimary({
    assignment: DIRECTORY_ASSIGNMENT,
    member: memberRow(),
    headers: {},
  });

  assert.equal(result.state, 'ok', JSON.stringify(result));
  assert.equal(result.code, 'directory_member_applied');
  assert.equal(result.sent, 1);
  assert.deepEqual(directDials, [`${directUrl}${directoryModule.DIRECTORY_MEMBER_PATH}`]);
  assert.equal(linkCalls.length, 0, 'a successful direct dial never climbs the hub');
  assert.equal(forwarded.length, 0, 'nothing was relayed');
});

test("a relayed announcement is admitted ONLY for the sending machine's own id", async () => {
  const { rows, upserts } = setupDirectory({ targetUrl: FORWARD_URL, fetch: deadRowFetch });
  const thirdParty = directoryModule.buildAnnouncement({
    assignment: DIRECTORY_ASSIGNMENT,
    targetInstanceId: TARGET_ID,
    member: { instanceId: OTHER_MEMBER_ID, urls: [OTHER_MEMBER_URL] },
  });

  // The DIRECT HTTP lane keeps its pre-existing rule: a primary's copy of a third party's row is the
  // shape the primary itself relays (`directory_source_not_primary` is the standby's rule there).
  assert.equal(
    directoryModule.validateMemberUpsert({ body: thirdParty, peerInstanceId: MEMBER_ID, isPoolMember: () => true }).member.instanceId,
    OTHER_MEMBER_ID,
  );
  // The RELAYED lane refuses it BY NAME, with a status: the relay knows which box it speaks for.
  assert.throws(
    () => directoryModule.validateMemberUpsert({
      body: thirdParty,
      peerInstanceId: MEMBER_ID,
      isPoolMember: () => true,
      requireOwnId: true,
    }),
    (error) => {
      assert.equal(error.code, 'directory_source_not_member');
      assert.equal(error.status, 403);
      return true;
    },
  );

  // End to end: the box announcing a row that is not its own is refused, and NOTHING is written.
  const result = await directoryModule.announceToPrimary({
    assignment: DIRECTORY_ASSIGNMENT,
    member: { instanceId: OTHER_MEMBER_ID, urls: [OTHER_MEMBER_URL] },
    headers: {},
  });
  assert.equal(result.state, 'pending', JSON.stringify(result));
  assert.equal(result.code, 'directory_source_not_member');
  assert.equal(result.sent, 1, 'the body did reach the target — the target refused it');
  assert.deepEqual(upserts, [], 'a refused announcement writes nothing');
  assert.equal(rows.find((row) => row.instanceId === OTHER_MEMBER_ID).url, OTHER_MEMBER_URL, 'the row is untouched');
});

test('the directory pair is in the closed relayable sets, machine-scoped, and registered on the lane', () => {
  for (const op of ['population.directory_announce', 'population.directory_read']) {
    assert.ok(hubBridge.RELAYABLE_OPS.includes(op), `RELAYABLE_OPS=${hubBridge.RELAYABLE_OPS.join(', ')}`);
    assert.ok(hubBridge.MACHINE_SCOPED_RELAY_OPS.includes(op), `MACHINE_SCOPED_RELAY_OPS=${hubBridge.MACHINE_SCOPED_RELAY_OPS.join(', ')}`);
    assert.ok(hubBridge.listOps().includes(op), `${op} is registered`);
  }
});

/* ================================================================================================
 * THE MEMBER'S ROSTER SYNC.
 *
 * THE DEFECT THIS PINS. A member's address facts reached the rest of the fleet ONCE, at join, and no
 * member ever read the directory back. When the primary moved, nothing re-announced to
 * it, so the new primary kept the DEAD forward rows it held for its members and no member ever learned
 * a peer's row. Nothing on a non-coordinator refreshed any copy of the roster.
 *
 * WHAT THIS SECTION DRIVES. The REAL lib/population-roster-sync.js module, with the two carriers
 * injected (so no socket is opened and no name is resolved) and — for the merge cases — the REAL
 * lib/population-directory.js `applyMemberUpsert` over the same fake row store the receiver tests use.
 * The authority is always the LIVE assignment, never a machine name: case (f) switches the assignment's
 * primary A→B and asserts the next tick announces to B and reads B.
 * ============================================================================================== */

const selfRecordModule = require('../lib/population-self-record');
const rosterSyncModule = require('../lib/population-roster-sync');

const SYNC_SELF = 'ctm-sync-self-fixture-3456';
const SYNC_PRIMARY_A = 'ctm-sync-primary-a-fixture-3456';
const SYNC_PRIMARY_B = 'ctm-sync-primary-b-fixture-3456';
// RFC 5737 TEST-NET-1 / RFC 6761 `.localhost`: documentation addresses that can never be dialled.
const SYNC_SELF_URL = 'https://192.0.2.30:3466';
const SYNC_PRIMARY_A_URL = 'https://192.0.2.31:3466';
const SYNC_PRIMARY_B_URL = 'https://192.0.2.32:3466';

function syncAssignment(primary, revision = 4) {
  return { poolId: POOL_ID, authorityId: 'owner-fixture-1', revision, coordinatorIds: [primary] };
}

/**
 * The member's sync, wired the way server/init/13.js wires it: the REAL self record
 * (lib/population-self-record.js) over a fake rev store, and the two carriers scripted. The read
 * models a primary that applied everything we announced, so an idle tick really is idle.
 */
function syncHarness({ primary = SYNC_PRIMARY_A, urls = [SYNC_SELF_URL] } = {}) {
  const state = { urls: [...urls], revEntry: null, primaryRow: null, readRows: null, readStatus: 200, clock: 100000 };
  const announcements = [];
  const reads = [];
  const sync = rosterSyncModule.createRosterSync({
    configuration: () => ({ configured: true, revision: 1, assignment: syncAssignment(primary), updatedAt: 1 }),
    selfInstanceId: () => SYNC_SELF,
    selfRecord: () => selfRecordModule.selfRecord({
      instanceId: () => SYNC_SELF,
      displayName: () => 'sync-fixture-box',
      selfUrls: () => [...state.urls],
      revStore: { get: () => state.revEntry, set: (entry) => { state.revEntry = entry; } },
    }),
    peerHeaders: () => ({ Authorization: `Bearer ${CURRENT_TOKEN}` }),
    announceToPrimary: async (args) => {
      announcements.push(args);
      state.primaryRow = { instanceId: args.member.instanceId, urls: [...args.member.urls], rev: args.member.rev };
      return { state: 'ok', code: 'directory_member_applied', sent: 1 };
    },
    readDirectory: async (args) => {
      reads.push(args);
      if (state.readStatus !== 200) return { status: state.readStatus, rows: [], etag: '"pd-sync-304"' };
      const rows = state.readRows ? state.readRows() : (state.primaryRow ? [state.primaryRow] : []);
      return { status: 200, rows, etag: `"pd-sync-${reads.length}"` };
    },
    now: () => state.clock,
  });
  return { state, announcements, reads, sync, advance: (ms) => { state.clock += ms; } };
}

test('a member announces its own record once, and not again while acknowledged and unchanged', async () => {
  const h = syncHarness();

  const first = await h.sync.tick();
  assert.equal(first.announced, true);
  assert.equal(first.acknowledged, true, JSON.stringify(first));
  assert.equal(h.announcements.length, 1);
  assert.equal(h.announcements[0].member.instanceId, SYNC_SELF);
  assert.equal(h.announcements[0].member.rev, 1, 'the record rides its own local revision');
  assert.equal(h.announcements[0].assignment.coordinatorIds[0], SYNC_PRIMARY_A, 'the LIVE primary, never a name');
  assert.equal(h.announcements[0].member.urls[0], SYNC_SELF_URL, 'the record carries this machine own dial url');

  // An acknowledged member whose facts did not move says nothing: one 304 read per 5 minutes is the
  // whole steady state.
  h.advance(1000);
  const second = await h.sync.tick();
  assert.equal(second.announced, false, JSON.stringify(second));
  assert.equal(second.announceReason, 'up_to_date');
  assert.equal(h.announcements.length, 1, 'nothing was re-announced');

  // A MOVED fact is news: the digest moved, so the revision advances and the record goes out again.
  h.state.urls = ['https://192.0.2.99:3466'];
  h.advance(1000);
  const third = await h.sync.tick();
  assert.equal(third.announced, true);
  assert.equal(third.announceReason, 'record_changed');
  assert.equal(h.announcements.length, 2);
  assert.equal(h.announcements[1].member.rev, 2, 'the revision advanced with the digest');
});

test('an unchanged record is re-announced when the last read shows the primary has no row (or an older one) for us', async () => {
  const h = syncHarness();
  // The primary answers 200 with nothing for us: exactly the state a coordinator switch leaves behind.
  h.state.readRows = () => [];

  await h.sync.tick();
  assert.equal(h.announcements.length, 1, 'the first tick announces');

  h.advance(1000);
  const second = await h.sync.tick();
  assert.equal(second.announceReason, 'primary_row_missing');
  assert.equal(second.announced, true, 'a missing row on the primary is why we announce again');

  // …and an OLDER revision than ours is the same story: the primary's copy is stale, so it is re-sent.
  // The stale rev has to be OBSERVED first — the reason is a fact about the LAST read — so the read that
  // follows the window (the only read that is one request per 5 minutes) is the one that
  // teaches us the primary holds no rev of our row.
  h.state.readRows = () => [{ instanceId: SYNC_SELF, urls: [SYNC_SELF_URL] }]; // no rev == older than rev 1
  h.advance(rosterSyncModule.DIRECTORY_SYNC_MS);
  const observed = await h.sync.tick();
  assert.equal(observed.readStatus, 200, 'the 5-minute read is due and it sees the primary row');
  assert.equal(h.reads.length, 2, 'the read really happened');

  h.advance(1000);
  const third = await h.sync.tick();
  assert.equal(third.announceReason, 'primary_row_stale');
  assert.equal(third.announced, true);
});

test('the read is one conditional request per 5 minutes, a 304 changes nothing, and a primary never reads', async () => {
  const h = syncHarness();
  await h.sync.tick();
  assert.equal(h.reads.length, 1, 'the first tick reads');
  assert.equal(h.reads[0].targetId, SYNC_PRIMARY_A);

  // Inside the window: no second read, whatever the clock did in between.
  h.advance(rosterSyncModule.DIRECTORY_SYNC_MS - 1000);
  await h.sync.tick();
  assert.equal(h.reads.length, 1, 'a tick inside the 5-minute window reads nothing');

  // The steady state really is a conditional read: the tag the walk returned travels as If-None-Match.
  h.advance(2000);
  await h.sync.tick();
  assert.equal(h.reads.length, 2, 'one read per 5 minutes');
  assert.equal(h.reads[1].ifNoneMatch, '"pd-sync-1"', "the client's own last tag travels");

  // A 304 is the whole answer: nothing is applied and nothing changes.
  h.state.readStatus = 304;
  h.advance(rosterSyncModule.DIRECTORY_SYNC_MS);
  const unchanged = await h.sync.tick();
  assert.equal(unchanged.readStatus, 304);
  assert.equal(unchanged.applied, 0);
  assert.equal(unchanged.announced, false, 'a 304 is not news');

  // A machine that IS the primary does NOTHING at all: no announce, no read.
  const primary = syncHarness({ primary: SYNC_PRIMARY_A });
  const primarySync = rosterSyncModule.createRosterSync({
    configuration: () => ({ configured: true, revision: 1, assignment: syncAssignment(SYNC_PRIMARY_A), updatedAt: 1 }),
    selfInstanceId: () => SYNC_PRIMARY_A,
    selfRecord: () => ({ instanceId: SYNC_PRIMARY_A, urls: [SYNC_PRIMARY_A_URL], rev: 1 }),
    announceToPrimary: async () => { throw new Error('the primary must never announce'); },
    readDirectory: async () => { throw new Error('the primary must never read'); },
    now: () => primary.state.clock,
  });
  const onPrimary = await primarySync.tick();
  assert.equal(onPrimary.ok, true);
  assert.equal(onPrimary.role, 'primary');
  assert.equal(onPrimary.announced, false);
  assert.equal(onPrimary.readStatus, 0);
});

test('a read-back applies other ids by the rev rule, adds learned ids to the pool, never deletes, and never takes a loopback address', async () => {
  const KNOWN_PEER = 'ctm-sync-known-peer-fixture';
  const NEW_PEER = 'ctm-sync-new-peer-fixture';
  const LOOPBACK_PEER = 'ctm-sync-loopback-peer-fixture';
  const MIXED_PEER = 'ctm-sync-mixed-peer-fixture';
  const rows = [
    // The stored copy of KNOWN_PEER is at record_rev 7 — NEWER than the rev 3 the primary serves for it.
    { instanceId: KNOWN_PEER, displayName: 'known', url: 'https://192.0.2.40:3466', urls: ['https://192.0.2.40:3466'], recordRev: 7, enabled: 1 },
  ];
  const deletes = [];
  const removals = [];
  const db = {
    listMachineRows: () => rows,
    upsertMachineRow: async (row) => {
      const found = rows.find((entry) => entry.instanceId === row.instanceId);
      const target = found || { instanceId: row.instanceId, enabled: 1 };
      target.displayName = row.displayName;
      target.url = row.url;
      target.urls = [...row.urls];
      if (Number.isSafeInteger(row.recordRev) && row.recordRev > 0) target.recordRev = row.recordRev;
      if (!found) rows.push(target);
      return 1;
    },
    deleteMachineRow: async (id) => { deletes.push(id); return 1; },
  };
  const members = [SYNC_SELF, SYNC_PRIMARY_A];
  const pool = {
    isMember: (id) => members.includes(String(id)),
    members: () => [...members],
    addMember: async (id) => { const wanted = String(id); if (wanted && !members.includes(wanted)) members.push(wanted); return [...members]; },
    removeMember: async (id) => { removals.push(id); return [...members]; },
    bumpRoster: async () => ({ revision: 2, updatedAt: 10, by: SYNC_SELF }),
  };
  // `applyMemberUpsert` reads the copy it is about to compare through the directory's own row list.
  directoryModule.configure({ listRows: () => rows, isPoolMember: (id) => pool.isMember(id) });

  const h = syncHarness();
  h.sync.configure({ db, pool });
  h.state.readRows = () => ([
    { instanceId: SYNC_SELF, urls: ['https://192.0.2.30:3466'], rev: 9 },        // our own row: never touched
    { instanceId: NEW_PEER, displayName: 'new', urls: ['https://192.0.2.41:3466'], rev: 4 },
    { instanceId: KNOWN_PEER, urls: ['https://192.0.2.42:3466'], rev: 3 },       // OLDER than our rev 7
    { instanceId: LOOPBACK_PEER, urls: ['http://127.0.0.1:3456'], rev: 2 },      // nothing dialable
    { instanceId: MIXED_PEER, urls: ['http://mixed-fixture.localhost:3556', 'https://192.0.2.43:3466'], rev: 2 },
  ]);

  const tick = await h.sync.tick();
  assert.equal(tick.readStatus, 200);
  assert.equal(tick.applied, 2, 'the new id and the mixed-address row were applied');
  assert.equal(tick.skipped, 2, 'the older revision and the loopback-only row were not');

  const stored = (id) => rows.find((row) => row.instanceId === id);
  assert.equal(stored(NEW_PEER).url, 'https://192.0.2.41:3466', 'a new id is ADDED');
  assert.equal(stored(NEW_PEER).recordRev, 4);
  assert.equal(stored(KNOWN_PEER).url, 'https://192.0.2.40:3466', 'an older revision NEVER replaces the copy we hold');
  assert.equal(stored(KNOWN_PEER).recordRev, 7);
  assert.equal(stored(LOOPBACK_PEER), undefined, 'a loopback-only row is never stored at all');
  assert.equal(stored(MIXED_PEER).url, 'https://192.0.2.43:3466', 'the forward is dropped, the real address is the row address');
  assert.deepEqual(stored(MIXED_PEER).urls, ['https://192.0.2.43:3466']);
  assert.deepEqual(deletes, [], 'a sync never deletes a row');
  assert.deepEqual(removals, [], 'a sync never removes a pool member');

  // "Only ADD": every learned id joined the pool member set…
  assert.ok(pool.isMember(NEW_PEER), 'the learned id was added to the pool member set');
  assert.ok(pool.isMember(MIXED_PEER));
  // …and the machine's own row was never written (there is no self row in this store, and none appeared).
  assert.equal(rows.some((row) => row.instanceId === SYNC_SELF), false, 'our own row is never a sync target');
});

test('(unit): switching the assignment primary A→B makes the very next tick announce to B and read B', async () => {
  let assignment = syncAssignment(SYNC_PRIMARY_A);
  const announcements = [];
  const reads = [];
  const sync = rosterSyncModule.createRosterSync({
    configuration: () => ({ configured: true, revision: 1, assignment, updatedAt: 1 }),
    selfInstanceId: () => SYNC_SELF,
    selfRecord: () => ({ instanceId: SYNC_SELF, urls: [SYNC_SELF_URL], rev: 1 }),
    announceToPrimary: async (args) => { announcements.push(args); return { state: 'ok', code: 'directory_member_applied', sent: 1 }; },
    readDirectory: async (args) => { reads.push(args); return { status: 200, rows: [], etag: '"pd-a"' }; },
    now: () => 1000,
  });

  await sync.tick();
  assert.equal(announcements[0].assignment.coordinatorIds[0], SYNC_PRIMARY_A);
  assert.equal(reads[0].targetId, SYNC_PRIMARY_A);

  // The coordinator role moves to B — nothing else changes, and nothing is cached across the move.
  assignment = syncAssignment(SYNC_PRIMARY_B, 5);
  const moved = await sync.tick();
  assert.equal(moved.announced, true);
  assert.equal(moved.announceReason, 'primary_changed');
  assert.equal(announcements.length, 2);
  assert.equal(announcements[1].assignment.coordinatorIds[0], SYNC_PRIMARY_B, 'the announce follows the ROLE, not a host');
  assert.equal(reads.length, 2, 'an assignment change forces the read immediately, inside the 5-minute window');
  assert.equal(reads[1].targetId, SYNC_PRIMARY_B);
  assert.equal(reads[1].ifNoneMatch, '', 'a different primary can never be answered by the old primary tag');
});

test('a refused announce is REPORTED and never acknowledged, so the next tick tries again', async () => {
  const sync = rosterSyncModule.createRosterSync({
    configuration: () => ({ configured: true, revision: 1, assignment: syncAssignment(SYNC_PRIMARY_A), updatedAt: 1 }),
    selfInstanceId: () => SYNC_SELF,
    selfRecord: () => ({ instanceId: SYNC_SELF, urls: [SYNC_SELF_URL], rev: 1 }),
    announceToPrimary: async () => ({ state: 'pending', code: 'directory_transport_failed', sent: 1 }),
    readDirectory: async () => ({ status: 0, rows: [], etag: '', code: 'directory_transport_failed' }),
    now: () => 1000,
  });
  const first = await sync.tick();
  assert.equal(first.announced, true);
  assert.equal(first.acknowledged, false);
  assert.equal(first.code, 'directory_transport_failed');
  assert.equal(sync.state().lastAck, null, 'nothing is acknowledged by a refusal');
  const second = await sync.tick();
  assert.equal(second.announced, true, 'an unacknowledged member keeps announcing');
  assert.equal(second.announceReason, 'never_acknowledged');
});

test('tick() is SINGLE-FLIGHT: two concurrent callers are one announce/read pair, never two', async () => {
  let announces = 0;
  let reads = 0;
  const sync = rosterSyncModule.createRosterSync({
    configuration: () => ({ configured: true, revision: 1, assignment: syncAssignment(SYNC_PRIMARY_A), updatedAt: 1 }),
    selfInstanceId: () => SYNC_SELF,
    selfRecord: () => ({ instanceId: SYNC_SELF, urls: [SYNC_SELF_URL], rev: 1 }),
    // The carriers yield once, so BOTH ticks are genuinely in flight together — the only shape in which
    // a missing guard would show up as a second announcement.
    announceToPrimary: async () => { announces += 1; await new Promise((resolve) => setImmediate(resolve)); return { state: 'ok', code: 'directory_member_applied', sent: 1 }; },
    readDirectory: async () => { reads += 1; await new Promise((resolve) => setImmediate(resolve)); return { status: 200, rows: [], etag: '"pd-single-flight"' }; },
    now: () => 1000,
  });

  const [first, second] = await Promise.all([sync.tick(), sync.tick()]);
  assert.equal(announces, 1, 'the second caller joined the in-flight tick');
  assert.equal(reads, 1);
  assert.deepEqual(second, first, 'both callers see the very same result');
  assert.equal(first.announced, true);
  assert.equal(first.acknowledged, true);
});

/* ================================================================================================
 * A DIRECTORY REFUSAL NAMES ITS CAUSE.
 *
 * The directory ladder collapses every transport fault into `directory_transport_failed` so the refusal
 * stays RELAY-ELIGIBLE (RELAY_FALLBACK_CODES). That collapse is correct and stays; what was missing is
 * the underlying code — a `machine_tls_pin_mismatch` looked exactly like an `ECONNREFUSED`. `requestJson`
 * now attaches it as `cause`, and the roster-sync refusal lines print it, so a log reads
 * `directory_transport_failed (cause machine_tls_pin_mismatch)` instead of hiding the real fault.
 * ============================================================================================== */

test('requestJson keeps the directory_transport_failed collapse and attaches the underlying cause', async () => {
  const pathname = '/api/population/directory';
  const base = 'https://192.0.2.12:3466'; // RFC 5737 TEST-NET-1: a documentation address, never dialled

  // A mismatching pinned target: the peer transport rejects `machine_tls_pin_mismatch` before one byte.
  const mismatch = await directoryModule.requestJson({
    baseUrl: base, pathname,
    fetchImpl: async () => { throw Object.assign(new Error('machine_tls_pin_mismatch'), { code: 'machine_tls_pin_mismatch', presentedSpki: 'a1'.repeat(32) }); },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'directory_transport_failed', 'the collapse is unchanged (relay eligibility)');
  assert.equal(mismatch.cause, 'machine_tls_pin_mismatch', 'and the transport code rides along');

  // A WHATWG `fetch` failure hides the OS error on `.cause` — read it there too.
  const refused = await directoryModule.requestJson({
    baseUrl: base, pathname,
    fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }); },
  });
  assert.equal(refused.code, 'directory_transport_failed');
  assert.equal(refused.cause, 'ECONNREFUSED');

  // A fault with no code at all invents no field.
  const bare = await directoryModule.requestJson({ baseUrl: base, pathname, fetchImpl: async () => { throw new Error('boom'); } });
  assert.equal(bare.code, 'directory_transport_failed');
  assert.equal('cause' in bare, false, 'no cause is invented when the error carries none');

  // The relay step is still taken for this code — the whole point of keeping the collapse.
  assert.ok(directoryModule.RELAY_FALLBACK_CODES.includes('directory_transport_failed'), 'directory_transport_failed is still relay-eligible');
});

test('the refusal log lines print the underlying cause when the verdict carries one', async () => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.map((value) => String(value)).join(' ')); };
  try {
    const sync = rosterSyncModule.createRosterSync({
      configuration: () => ({ configured: true, revision: 1, assignment: syncAssignment(SYNC_PRIMARY_A), updatedAt: 1 }),
      selfInstanceId: () => SYNC_SELF,
      selfRecord: () => ({ instanceId: SYNC_SELF, urls: [SYNC_SELF_URL], rev: 1 }),
      announceToPrimary: async () => ({ state: 'pending', code: 'directory_transport_failed', cause: 'machine_tls_pin_mismatch', sent: 1 }),
      readDirectory: async () => ({ status: 0, rows: [], etag: '', code: 'directory_transport_failed', cause: 'machine_tls_pin_mismatch' }),
      now: () => 1000,
    });

    const result = await sync.tick();
    assert.equal(result.code, 'directory_transport_failed', 'the code the round reports is unchanged');
    assert.ok(
      lines.some((line) => line.includes('directory announce refused: directory_transport_failed (cause machine_tls_pin_mismatch)')),
      `the announce refusal names the cause (${JSON.stringify(lines)})`,
    );
    assert.ok(
      lines.some((line) => line.includes('directory read refused: directory_transport_failed (cause machine_tls_pin_mismatch)')),
      `the read refusal names the cause (${JSON.stringify(lines)})`,
    );

    // A verdict with no cause keeps the plain line (no invented parenthesis).
    lines.length = 0;
    const plain = rosterSyncModule.createRosterSync({
      configuration: () => ({ configured: true, revision: 1, assignment: syncAssignment(SYNC_PRIMARY_B), updatedAt: 1 }),
      selfInstanceId: () => SYNC_SELF,
      selfRecord: () => ({ instanceId: SYNC_SELF, urls: [SYNC_SELF_URL], rev: 1 }),
      announceToPrimary: async () => ({ state: 'pending', code: 'directory_transport_failed', sent: 1 }),
      readDirectory: async () => ({ status: 0, rows: [], etag: '', code: 'directory_transport_failed' }),
      now: () => 1000,
    });
    await plain.tick();
    assert.ok(lines.some((line) => line.endsWith('directory_transport_failed')), `no cause ⇒ the plain line (${JSON.stringify(lines)})`);
    assert.ok(lines.every((line) => !line.includes('(cause')), 'nothing invented a cause');
  } finally {
    console.error = original;
  }
});

/* ================================================================================================
 * THE COORDINATOR'S ROWLESS POKE.
 *
 * THE DEFECT THIS PINS. The coordinator issues every credential a member needs (peer.memberKey, the LAN
 * pin, relay origins, urls, membership), but a member only ever PULLED the directory — at most once per
 * 300 s — so it could miss another member's key for five minutes, or forever if its read kept failing.
 * The push: the coordinator tells its members "the directory moved", and they run their
 * existing authenticated read NOW.
 *
 * WHAT IS DRIVEN HERE. The REAL lib/population-directory.js fan-out (with the transport and the
 * coalescing clock injected), the REAL lib/api/population-directory.js route handler (with a
 * fabricated req.ctmAuth), and the REAL lib/population-roster-sync.js `readNow` (with the
 * read carrier injected). Only the transport, the clock and the row store are fakes — no port is opened.
 * ============================================================================================== */

const nodeCrypto = require('node:crypto');

// Neutral fixture identities only (the pre-commit privacy scan rejects real machine names and IPs).
const POKE_SELF = 'ctm-poke-self-fixture-3456';
const POKE_STANDBY = 'ctm-poke-standby-fixture-3456';
const POKE_MEMBER_A = 'ctm-poke-member-a-fixture-3456';
const POKE_MEMBER_B = 'ctm-poke-member-b-fixture-3456';
const POKE_DISABLED = 'ctm-poke-disabled-fixture-3456';
const POKE_NON_MEMBER = 'ctm-poke-non-member-fixture-3456'; // enabled, registered, NOT a pool member
// RFC 5737 TEST-NET-1: documentation addresses that can never be dialled.
const POKE_SELF_URL = 'https://192.0.2.50:3456';
const POKE_A_URL = 'https://192.0.2.51:3456';
const POKE_B_URL = 'https://192.0.2.52:3456';
const POKE_NON_MEMBER_URL = 'https://192.0.2.54:3456';
const POKE_PEER_CONTROL = 'peer-control';

/** An Ed25519 SPKI public key, base64 — the row wire gate keeps ONLY a real member key. */
function ed25519MemberKey() {
  return nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

/**
 * The ROOT's poke fan-out under test: the REAL lib/population-directory.js, with the transport, the
 * coalescing clock and the timer injected so nothing dials and nothing waits 2 s.
 */
function pokeHarness({ rows, self = POKE_SELF, coordinatorIds = [POKE_SELF], revision = 5, isPoolMember } = {}) {
  directoryApi._resetForTests(); // also resets the core module's own deps AND its poke ledger
  const pokes = [];
  const timers = [];
  const state = { clock: 100000 };
  directoryModule.configure({
    configuration: () => ({ configured: true, revision, assignment: { ...DIRECTORY_ASSIGNMENT, coordinatorIds }, updatedAt: 1 }),
    listRows: () => rows,
    isPoolMember: isPoolMember === undefined ? () => true : isPoolMember, // null = an UNWIRED predicate
    selfInstanceId: () => self,
    now: () => state.clock,
    setTimer: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return entry; },
    clearTimer: (entry) => { if (entry) entry.cleared = true; },
    pokeTransport: {
      postPoke: async ({ baseUrl, body, headers, deadlineMs }) => {
        pokes.push({ baseUrl, body, headers, deadlineMs });
        return { ok: true, status: 202, body: { ok: true, scheduled: true }, code: '' };
      },
    },
  });
  return { pokes, timers, state };
}

test('a rev bump on the root fans out ONE poke per enabled non-self member; two bumps coalesce to the later rev', async () => {
  const rows = [
    rowFor(POKE_SELF, POKE_SELF_URL),
    rowFor(POKE_MEMBER_A, POKE_A_URL),
    rowFor(POKE_MEMBER_B, POKE_B_URL),
    { ...rowFor(POKE_DISABLED, 'https://192.0.2.53:3456'), enabled: 0 },
  ];
  const h = pokeHarness({ rows });

  const first = directoryModule.pokeMembers(1);
  const second = directoryModule.pokeMembers(2);

  // One coalescing window for both bumps, and both callers share the single fan-out's promise.
  assert.equal(h.timers.length, 1, `one coalescing window, got ${h.timers.length}`);
  assert.equal(h.timers[0].ms, directoryModule.DIRECTORY_POKE_COALESCE_MS);
  assert.equal(first, second, 'the second bump folds into the pending fan-out');

  h.timers[0].fn(); // the window closes (a fake timer — no wall-clock wait)
  const result = await first;

  assert.equal(result.rev, 2, 'the single fan-out carries the LATER rev');
  assert.equal(result.targets, 2, 'the disabled row and self are not targets');
  assert.equal(result.poked, 2);
  assert.equal(result.failed, 0);
  assert.deepEqual(
    h.pokes.map((poke) => poke.baseUrl).sort(),
    [POKE_A_URL, POKE_B_URL].sort(),
    JSON.stringify(h.pokes),
  );
  assert.deepEqual(h.pokes.map((poke) => poke.body), [
    { rev: 2, assignmentRevision: 5 },
    { rev: 2, assignmentRevision: 5 },
  ]);
  assert.ok(h.pokes.every((poke) => poke.deadlineMs === directoryModule.DIRECTORY_POKE_DEADLINE_MS), 'a 5 s per-target deadline');
  assert.ok(h.pokes.every((poke) => poke.headers && typeof poke.headers === 'object'), 'each dial carries its own peer credential');
});

test('(F2): a registered row that is NOT a pool member is never poked', async () => {
  const rows = [rowFor(POKE_SELF, POKE_SELF_URL), rowFor(POKE_MEMBER_A, POKE_A_URL), rowFor(POKE_MEMBER_B, POKE_B_URL)];
  const h = pokeHarness({ rows });
  directoryModule.configure({ isPoolMember: (id) => id !== POKE_MEMBER_B }); // B: a legacy row that never joined
  const pending = directoryModule.pokeMembers(1);
  h.timers[0].fn();
  const result = await pending;
  assert.equal(result.targets, 1, JSON.stringify(result));
  assert.deepEqual(h.pokes.map((poke) => poke.baseUrl), [POKE_A_URL], 'only the pool member is dialled');
});

test('a STANDBY never pokes — only the pinned primary fans out', async () => {
  const rows = [rowFor(POKE_SELF, POKE_SELF_URL), rowFor(POKE_MEMBER_A, POKE_A_URL)];
  const h = pokeHarness({ rows, self: POKE_STANDBY, coordinatorIds: [POKE_SELF, POKE_STANDBY] });

  const result = await directoryModule.pokeMembers(1);

  assert.equal(result.skipped, 'not_root');
  assert.equal(h.timers.length, 0, 'no window is even opened on a standby');
  assert.deepEqual(h.pokes, [], 'a standby issues nothing of its own');
});

test('only pool MEMBERS are poke targets — an enabled non-member, and an unwired predicate, are never dialled', async () => {
  const rows = [rowFor(POKE_SELF, POKE_SELF_URL), rowFor(POKE_MEMBER_A, POKE_A_URL), rowFor(POKE_NON_MEMBER, POKE_NON_MEMBER_URL)];
  // A registered enabled non-member is skipped; an UNWIRED predicate fails CLOSED and dials nobody.
  for (const [isPoolMember, expected] of [[(id) => id === POKE_MEMBER_A, [POKE_A_URL]], [null, []]]) {
    const h = pokeHarness({ rows, isPoolMember });
    const flush = directoryModule.pokeMembers(1);
    h.timers[0].fn();
    assert.equal((await flush).targets, expected.length, JSON.stringify(h.pokes));
    assert.deepEqual(h.pokes.map((poke) => poke.baseUrl), expected, 'the fan-out never guesses a target');
  }
});

test('the write that moves the revision (applyMemberUpsert on the primary) schedules the fan-out', async () => {
  const rows = [rowFor(POKE_SELF, POKE_SELF_URL), rowFor(POKE_MEMBER_A, POKE_A_URL)];
  const h = pokeHarness({ rows });
  const pool = {
    isMember: () => true,
    addMember: async () => {},
    bumpRoster: async () => ({ revision: 9, updatedAt: 10, by: POKE_SELF }),
    rosterVersion: () => ({ revision: 9, updatedAt: 10, by: POKE_SELF }),
  };
  const upserts = [];
  const db = { upsertMachineRow: async (row) => { upserts.push(row); return 1; } };

  await directoryModule.applyMemberUpsert({
    member: { instanceId: POKE_MEMBER_B, urls: [POKE_B_URL], displayName: 'new-member' },
    db,
    pool,
  });

  assert.equal(upserts.length, 1, 'the row was written');
  assert.equal(h.timers.length, 1, 'the write opened exactly one coalescing window');

  h.timers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.pokes.length, 1, `one poke — to the OTHER enabled member only (${JSON.stringify(h.pokes)})`);
  assert.equal(h.pokes[0].baseUrl, POKE_A_URL);
  assert.equal(h.pokes[0].body.rev, 9, 'the poke carries the bumped directory revision');
});

/* ------------------------------------------------------------------------------------------------
 * NO POKE STORM — every member re-announces its OWN row to the coordinator every 30 s, so the
 * poke MUST NOT ride the announcement cadence. It rides a MATERIAL write only: an identical re-announce
 * (same urls, same name, no moved pin, no filled key, and no higher rev) is refused before the write, so
 * it neither bumps the roster nor reaches the fan-out (lib/population-directory.js applyMemberUpsert: the
 * `rev <= storedRev` early return and the `material` gate the hook sits inside).
 * ---------------------------------------------------------------------------------------------- */

test('(no poke storm): an identical re-announce — same rev, then rev-less — pokes ZERO times', async () => {
  const memberKey = ed25519MemberKey();
  const rows = [rowFor(POKE_SELF, POKE_SELF_URL), rowFor(POKE_MEMBER_A, POKE_A_URL)];
  const h = pokeHarness({ rows });
  // A REAL row store: the write lands in the same `rows` the core reads back through `listRows()`, so the
  // second announcement sees the row the first one stored (the live re-announce is exactly this).
  const db = {
    upsertMachineRow: async (row) => {
      const found = rows.find((entry) => String(entry.instanceId) === String(row.instanceId));
      if (found) {
        found.displayName = row.displayName; found.url = row.url; found.urls = [...row.urls];
        found.recordRev = row.recordRev; if (row.peer) found.peer = row.peer;
      } else {
        rows.push({ instanceId: row.instanceId, displayName: row.displayName, url: row.url, urls: [...row.urls], enabled: 1, recordRev: row.recordRev, peer: row.peer });
      }
      return 1;
    },
  };
  const bumpRevision = { revision: 9, updatedAt: 10, by: POKE_SELF };
  const bumps = [];
  const pool = {
    isMember: () => true,
    addMember: async () => {},
    bumpRoster: async () => { bumps.push(1); return bumpRevision; },
    rosterVersion: () => bumpRevision,
  };
  const announcement = { instanceId: POKE_MEMBER_B, urls: [POKE_B_URL], displayName: 'steady-member', rev: 4, peer: { memberKey } };

  const first = await directoryModule.applyMemberUpsert({ member: announcement, db, pool });
  assert.equal(first.applied, true, 'the FIRST announcement is material — the row is new here');
  assert.equal(bumps.length, 1, 'and it moves the roster exactly once');
  assert.equal(h.timers.length, 1, 'the material write opened one coalescing window');
  h.timers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  const pokesAfterFirst = h.pokes.length;
  assert.equal(pokesAfterFirst, 2, `one poke per non-self member — the stored rows A and B (${JSON.stringify(h.pokes)})`);
  assert.deepEqual(h.pokes.map((poke) => poke.baseUrl).sort(), [POKE_A_URL, POKE_B_URL].sort());

  // The live cadence: the SAME row, the SAME rev, 30 s later.
  const sameRev = await directoryModule.applyMemberUpsert({ member: { ...announcement, peer: { ...announcement.peer } }, db, pool });
  assert.equal(sameRev.applied, false, 'an identical equal-rev re-announce does not apply');
  assert.equal(sameRev.stale, true, 'it is refused as stale BEFORE the write');

  // A rev-less identical re-announce (a legacy peer / the demand paths) is the same no-op through the
  // `material` gate instead — and still never pokes.
  const noRev = await directoryModule.applyMemberUpsert({ member: { ...announcement, rev: undefined, peer: { ...announcement.peer } }, db, pool });
  assert.equal(noRev.applied, false, 'a rev-less identical re-announce is not material');
  assert.equal(noRev.replayed, true);

  assert.equal(bumps.length, 1, 'the roster never moved on a re-announce');
  assert.equal(h.timers.length, 1, 'NO second coalescing window');
  assert.equal(h.pokes.length, pokesAfterFirst, 'ZERO extra pokes — the 30 s cadence is not a poke storm');
});

/* ------------------------------------------------------------------------------------------------
 * REMOVAL — the OTHER revision mover: a member is removed. Driven through the REAL removal
 * handler (lib/api/machine-directory-pairing.js `handleMachineRemove`) with the core configured as the
 * PRIMARY, so the poke the handler fires is the real `pokeMembers` on this machine's root gate.
 * ---------------------------------------------------------------------------------------------- */

test('(removal): the ROOT\'s member removal pokes the remaining members to re-read', async () => {
  const pairingApi = require('../lib/api/machine-directory-pairing');
  const rows = [rowFor(POKE_SELF, POKE_SELF_URL), rowFor(POKE_MEMBER_A, POKE_A_URL), rowFor(POKE_MEMBER_B, POKE_B_URL)];
  const h = pokeHarness({ rows }); // the core is the ROOT (POKE_SELF is coordinatorIds[0]) with a fake clock
  const members = new Set([POKE_SELF, POKE_MEMBER_A, POKE_MEMBER_B]);
  const pool = {
    hasPool: () => true,
    isMember: (id) => members.has(String(id)),
    removeMember: async (id) => { members.delete(String(id)); return [...members]; },
    bumpRoster: async () => ({ revision: 12, updatedAt: 20, by: POKE_SELF }),
    rosterVersion: () => ({ revision: 12, updatedAt: 20, by: POKE_SELF }),
    rotate: async () => 'ctmpool1_rotated.fixture-token',
  };
  const sent = [];
  pairingApi.configure({
    db: {
      listMachineRows: () => rows,
      // A real removal: the row is GONE before the fan-out reads the store, so the removed machine is not a target.
      deleteMachineRow: async (id) => { const at = rows.findIndex((row) => String(row.instanceId) === String(id)); if (at >= 0) rows.splice(at, 1); return 1; },
    },
    pool,
    registry: { noteRegistryChanged() {} },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    fetchImpl: async () => jsonResponse({ ok: true }),
    instanceId: () => POKE_SELF,
    // No remaining member to delta/rotate: this case is about the POKE the removal fires.
    rosterMembers: () => [],
    configuration: () => ({ configured: true, revision: 5, assignment: { ...DIRECTORY_ASSIGNMENT, coordinatorIds: [POKE_SELF] }, updatedAt: 1 }),
    peerHeadersFor: () => ({}),
    reachLinked: () => false,
    ready: () => Promise.resolve(),
  });
  try {
    await pairingApi.handleMachineRemove({}, {}, null, { 1: POKE_MEMBER_B });

    assert.equal(sent[0].status, 200, JSON.stringify(sent[0]));
    assert.equal(sent[0].payload.removed, 1);
    assert.equal(h.timers.length, 1, 'the removal opened exactly one coalescing window');
    assert.equal(h.timers[0].ms, directoryModule.DIRECTORY_POKE_COALESCE_MS);

    h.timers[0].fn();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(h.pokes.map((poke) => poke.baseUrl), [POKE_A_URL], 'the REMAINING member is poked; the removed one is not');
    assert.equal(h.pokes[0].body.rev, 12, 'the poke carries the revision the removal bumped');
  } finally {
    pairingApi._resetForTests();
    directoryApi._resetForTests();
  }
});

/* ------------------------------------------------------------------------------------------------
 * The RECEIVER's readNow: single-flight, ETag-conditional, and it resets the 300 s pull.
 * ---------------------------------------------------------------------------------------------- */

test('three pokes during one running read produce at most ONE follow-up read', async () => {
  const reads = [];
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  let firstRead = true;
  const sync = rosterSyncModule.createRosterSync({
    configuration: () => ({ configured: true, revision: 1, assignment: syncAssignment(SYNC_PRIMARY_A), updatedAt: 1 }),
    selfInstanceId: () => SYNC_SELF,
    peerHeaders: () => ({ Authorization: `Bearer ${CURRENT_TOKEN}` }),
    readDirectory: async (args) => {
      reads.push(args);
      if (firstRead) { firstRead = false; await gate; } // hold the first read open
      return { status: 200, rows: [], etag: `"pd-poke-${reads.length}"` };
    },
    now: () => 1000,
  });

  const first = sync.readNow({ reason: 'poke', rev: 1 });
  const second = sync.readNow({ reason: 'poke', rev: 2 });
  const third = sync.readNow({ reason: 'poke', rev: 3 });
  assert.equal(reads.length, 1, 'the first poke opened the one read in flight');
  assert.equal(second, first, 'a poke during the read JOINS it');
  assert.equal(third, first);

  release();
  await first;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(reads.length, 2, 'exactly one follow-up read, however many pokes arrived');
});

test('a poke-driven read applies a member row it lacked (with peer.memberKey) with no 300 s wait', async () => {
  const LEARNED = 'ctm-poke-learn-fixture-3456';
  const memberKey = ed25519MemberKey();
  const rows = [];
  const members = [SYNC_SELF, SYNC_PRIMARY_A];
  const db = {
    listMachineRows: () => rows,
    upsertMachineRow: async (row) => {
      const found = rows.find((entry) => entry.instanceId === row.instanceId);
      const target = found || { instanceId: row.instanceId, enabled: 1 };
      target.displayName = row.displayName;
      target.url = row.url;
      target.urls = [...row.urls];
      if (row.peer) target.peer = row.peer;
      if (!found) rows.push(target);
      return 1;
    },
  };
  const pool = {
    isMember: (id) => members.includes(String(id)),
    members: () => [...members],
    addMember: async (id) => { const wanted = String(id); if (wanted && !members.includes(wanted)) members.push(wanted); return [...members]; },
    bumpRoster: async () => ({ revision: 2, updatedAt: 10, by: SYNC_SELF }),
  };
  directoryModule.configure({ listRows: () => rows, isPoolMember: (id) => pool.isMember(id) });

  const h = syncHarness();
  h.sync.configure({ db, pool });
  // The primary's page carries the row this member never had — a peer key included.
  h.state.readRows = () => ([
    { instanceId: LEARNED, displayName: 'learned', urls: ['https://192.0.2.60:3466'], rev: 4, peer: { memberKey, relayOrigins: [] } },
  ]);

  // No `tick()`: the poke ALONE must do it, long before any 300 s window.
  const result = await h.sync.readNow({ reason: 'poke', rev: 6 });

  assert.equal(result.readStatus, 200, JSON.stringify(result));
  assert.equal(result.applied, 1);
  assert.deepEqual(h.reads.map((read) => read.targetId), [SYNC_PRIMARY_A]);
  const stored = rows.find((row) => row.instanceId === LEARNED);
  assert.ok(stored, 'the poke-driven read learned the missing row');
  assert.equal(stored.peer.memberKey, memberKey, 'the row is held WITH its peer.memberKey');
  assert.equal(stored.url, 'https://192.0.2.60:3466');
});

test('readNow is a NO-OP on the root, and it resets the 300 s pull window', async () => {
  // The root itself: nothing to read — it already holds the directory it issues.
  const onRoot = rosterSyncModule.createRosterSync({
    configuration: () => ({ configured: true, revision: 1, assignment: syncAssignment(SYNC_PRIMARY_A), updatedAt: 1 }),
    selfInstanceId: () => SYNC_PRIMARY_A,
    readDirectory: async () => { throw new Error('the root must never read'); },
    now: () => 1000,
  });
  const rootResult = await onRoot.readNow({ reason: 'poke', rev: 1 });
  assert.equal(rootResult.role, 'primary');
  assert.equal(rootResult.readStatus, 0);

  // A member: the poke read resets the cadence, so a following tick inside 300 s reads nothing new.
  const h = syncHarness();
  await h.sync.tick();
  assert.equal(h.reads.length, 1, 'the first tick reads');
  h.advance(1000);
  const poked = await h.sync.readNow({ reason: 'poke', rev: 7 });
  assert.equal(poked.readStatus, 200);
  assert.equal(h.reads.length, 2, 'the poke read now, inside the window');
  h.advance(1000);
  await h.sync.tick();
  assert.equal(h.reads.length, 2, 'the poke pushed the next scheduled read a full window out');
});
