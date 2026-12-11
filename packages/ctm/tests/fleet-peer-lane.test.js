'use strict';

// @test-inputs: ../lib/fleet-session-lists.js ../lib/fleet-fanout.js ../lib/fleet-session-list-routes.js ../lib/hub-bridge.js ../lib/recent-session-catalog-response.js ../lib/machine-registry/parts/01-probe-agent.js ../lib/member-peer-probe.js ../lib/machine-registry.js ../public/js/session-search-utils.js

// Every hub reads every pool member, INCLUDING members reachable only over the relay.
// On the sender side: a member row that pins a `peer.memberKey` is dialled over the SIGNED peer lane
// (`peerCall`, op `fleet.list`, args `{route, query}`) and a row with no key keeps today's pool-header
// HTTP leg. Every transport and every clock is injected here, so "the lane was used" is proved
// by the recorded call, not by a timing coincidence.
// On the receiver side: the op the lane runs (`lib/fleet-session-list-routes.js`) applies the SAME
// caller authorization the `peerControl` HTTP route applies, answers only the registered fleet list
// routes, and hands its own handler `owner=self` with the route-level params stripped — so a caller can
// only ever be answered with THIS machine's own sessions.
// Fixtures are local copies of tests/fleet-session-list-routes.test.js (a test file never imports
// another test file).

const test = require('node:test');
const assert = require('node:assert/strict');

const fleet = require('../lib/fleet-session-lists');
const routes = require('../lib/fleet-session-list-routes');
const bridge = require('../lib/hub-bridge');
// The split aggregator FIRST: it is what populates the registry's state object (`S.reach`) the probe
// part reads at call time. The part itself is required after it, exactly as
// tests/machine-registry-placeholder-row.test.js does.
const registry = require('../lib/machine-registry');
const probeAgent = require('../lib/machine-registry/parts/01-probe-agent');

// fixtures

/** A registry row. `peer` is what makes it a relay-only (or peer-lane) member. */
function machine(instanceId, extra = {}) {
  return {
    instanceId,
    displayName: `box-${instanceId}`,
    url: `http://${instanceId}.example.test:3456`,
    enabled: true,
    health: 'reachable',
    ...extra,
  };
}

/** A relay-only member: no LAN address at all, only the pinned peer key. */
function relayOnly(instanceId) {
  return machine(instanceId, { url: '', peer: { memberKey: `mk-${instanceId}` } });
}

const RELAY_ROW = relayOnly('ctm-member-b-3456');
const PLAIN_ROW = machine('ctm-member-c-3456');

/** A `forwardMachineHttp`-shaped success carrying `rows` under `rowsKey`. */
function okList(rows, rowsKey = 'sessions') {
  return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ [rowsKey]: rows }) };
}

/** A `peerCall`-shaped success: the op result is the receiving handler's `{status, text}`. */
function okPeer(rows, rowsKey = 'sessions') {
  return { ok: true, result: { status: 200, text: JSON.stringify({ [rowsKey]: rows }) } };
}

/** Records every outbound call; `respond(request)` decides the answer. */
function recorder(respond) {
  const requests = [];
  const fn = (request) => {
    requests.push(request);
    return Promise.resolve(respond(request));
  };
  fn.requests = requests;
  return fn;
}

/** Injected clock: records instead of scheduling, so a leaked timer shows up as a non-empty queue. */
function fakeTimers() {
  const queue = new Map();
  let seq = 0;
  let fired = 0;
  return {
    get fired() { return fired; },
    queueSize() { return queue.size; },
    fire() {
      const [id] = [...queue.keys()];
      if (id === undefined) return false;
      const entry = queue.get(id);
      queue.delete(id);
      fired += 1;
      entry.fn();
      return true;
    },
    setTimeoutFn(fn, ms) {
      seq += 1;
      const id = seq;
      queue.set(id, { fn, ms });
      return { id, unref() {} };
    },
    clearTimeoutFn(timer) {
      if (timer && queue.has(timer.id)) queue.delete(timer.id);
    },
  };
}

/** A `res` stand-in that captures status/headers/body for the WRAPPER's own write. */
function fakeRes() {
  const state = { status: 0, headers: null, chunks: [] };
  return {
    state,
    writeHead(status, headers) { state.status = status; if (headers) state.headers = headers; return this; },
    setHeader(key, value) { state.headers = { ...(state.headers || {}), [key]: value }; return this; },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return this;
    },
    json() { return JSON.parse(Buffer.concat(state.chunks).toString('utf8')); },
    raw() { return Buffer.concat(state.chunks).toString('utf8'); },
  };
}

/** The local leg of a list route: today's handler, writing JSON with `writeHead` + `end`. */
function localJson(body, status = 200, contentType = 'application/json') {
  return (req, res) => {
    res.writeHead(status, { 'Content-Type': contentType });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
}

const SELF = { instanceId: 'ctm-self', displayName: 'hub-host' };

function routeDeps(overrides = {}) {
  return {
    machineRows: () => [],
    localIdentity: () => ({ ...SELF }),
    localOwnerIds: () => new Set(),
    // A FRESH stale cache per test: the production default is module-level shared state.
    lastGood: fleet.createFleetLastGood(),
    ...fakeTimers(),
    deadlineMs: 2_000,
    ...overrides,
  };
}

const fleetRecentUrl = (qs = 'scope=fleet&limit=200') => new URL(`http://hub.example/api/recent-sessions?${qs}`);

/** The local hub's own row, so the merged envelope always has a self entry. */
const LOCAL_BODY = { sessions: [{ sessionId: 'h-1', lastMessageAt: 40, title: 'hub one' }], total: 1 };

/** Runs one `GET /api/recent-sessions?scope=fleet` through the real wrapper and returns the body. */
async function runFleetRecent(deps) {
  const res = fakeRes();
  const handler = fleet.fleetRouted(routes.RECENT_SESSIONS_ROUTE, localJson(LOCAL_BODY), routes.recentSessionsSpec, deps);
  await handler({ method: 'GET', url: '/api/recent-sessions?scope=fleet&limit=200', headers: {} }, res, fleetRecentUrl());
  return res.json();
}

/** The `machines` entry the envelope reports for one member. */
function entryFor(body, instanceId) {
  return (body.machines || []).find((entry) => entry.machine_id === instanceId);
}

// — the sender side: which lane dials which member

test('a row with peer.memberKey is dialled over the signed lane (op fleet.list, args {route, query}); a row without one keeps the pool-header leg', async () => {
  const peerCall = recorder(() => okPeer([{ sessionId: 'b-1', ownerInstanceId: RELAY_ROW.instanceId, lastMessageAt: 30, title: 'on B' }]));
  const forward = recorder(() => okList([{ sessionId: 'c-1', ownerInstanceId: PLAIN_ROW.instanceId, lastMessageAt: 20, title: 'on C' }]));

  const body = await runFleetRecent(routeDeps({
    machineRows: () => [RELAY_ROW, PLAIN_ROW],
    peerCall,
    forward,
  }));

  // Exactly one lane call per member, and the relay-only row went over the SIGNED lane.
  assert.equal(peerCall.requests.length, 1, 'the peer-keyed row is dialled exactly once over the peer lane');
  assert.equal(forward.requests.length, 1, 'the key-less row is dialled exactly once over the pool-header leg');
  assert.equal(forward.requests[0].machine, PLAIN_ROW, 'the pool-header leg is never asked for the peer-keyed row');

  const call = peerCall.requests[0];
  assert.equal(call.op, 'fleet.list');
  assert.equal(call.args.route, routes.RECENT_SESSIONS_ROUTE);
  assert.equal(call.args.query, '?limit=200&owner=self');
  assert.equal(call.targetRow, RELAY_ROW);
  assert.equal(call.callerSessionId, 'fleet:ctm-self');
  assert.equal(call.deadlineMs, 2_000);

  // Both members answered, so both are `ok` and both contributed rows (deduped union by activityMs).
  assert.equal(entryFor(body, RELAY_ROW.instanceId).status, 'ok');
  assert.equal(entryFor(body, PLAIN_ROW.instanceId).status, 'ok');
  assert.equal(entryFor(body, RELAY_ROW.instanceId).count, 1);
  assert.equal(body.partial, false);
  assert.deepEqual(body.sessions.map((row) => row.sessionId), ['h-1', 'b-1', 'c-1']);
});

test('a member with no peer key never touches the signed lane', async () => {
  const peerCall = recorder(() => okPeer([]));
  const forward = recorder(() => okList([]));
  await runFleetRecent(routeDeps({ machineRows: () => [PLAIN_ROW], peerCall, forward }));
  assert.equal(peerCall.requests.length, 0);
  assert.equal(forward.requests.length, 1);
});

test('the leg names the route it is asking for (the search route rides the same lane)', async () => {
  const calls = [];
  const d = {
    peerCall: (call) => { calls.push(call); return Promise.resolve(okPeer([], 'results')); },
    forward: () => { throw new Error('the signed lane must be used for a peer-keyed row'); },
  };
  const result = await fleet.forwardFleetLeg(routes.SESSION_SEARCH_ROUTE, { machine: RELAY_ROW, search: '?q=needle&limit=7' }, d, SELF);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { route: routes.SESSION_SEARCH_ROUTE, query: '?q=needle&limit=7' });

  // No key => the caller's own forward, with the request object untouched.
  const request = { machine: PLAIN_ROW, search: '?q=needle' };
  const forwarded = await fleet.forwardFleetLeg(routes.SESSION_SEARCH_ROUTE, request, { peerCall: d.peerCall, forward: (r) => Promise.resolve({ ok: true, seen: r }) }, SELF);
  assert.equal(forwarded.seen, request);
});

test('a lane failure is ONE member\'s status — unreachable, error, or a rejection — never the fan-out\'s', async () => {
  const unreachable = recorder(() => ({ ok: false, error: { code: 'peer_unreachable' } }));
  const bodyDown = await runFleetRecent(routeDeps({
    machineRows: () => [RELAY_ROW, PLAIN_ROW],
    peerCall: unreachable,
    forward: recorder(() => okList([{ sessionId: 'c-1', lastMessageAt: 20 }])),
  }));
  assert.equal(entryFor(bodyDown, RELAY_ROW.instanceId).status, 'unreachable');
  assert.equal(entryFor(bodyDown, PLAIN_ROW.instanceId).status, 'ok');
  assert.equal(bodyDown.partial, true);

  // A named refusal from the receiving op is the fleet's `error` (it reached the box and refused).
  const refused = recorder(() => ({ ok: false, error: { code: 'fleet_caller_refused' } }));
  const bodyRefused = await runFleetRecent(routeDeps({ machineRows: () => [RELAY_ROW], peerCall: refused, forward: recorder(() => okList([])) }));
  assert.equal(entryFor(bodyRefused, RELAY_ROW.instanceId).status, 'error');

  // A lane that REJECTS is the same per-member status, and the other member still merges.
  const rejecting = () => Promise.reject(Object.assign(new Error('socket hang up'), { code: 'peer_call_failed' }));
  const bodyRejected = await runFleetRecent(routeDeps({
    machineRows: () => [RELAY_ROW, PLAIN_ROW],
    peerCall: rejecting,
    forward: recorder(() => okList([{ sessionId: 'c-1', lastMessageAt: 20 }])),
  }));
  assert.equal(entryFor(bodyRejected, RELAY_ROW.instanceId).status, 'error');
  assert.equal(entryFor(bodyRejected, PLAIN_ROW.instanceId).status, 'ok');
  assert.deepEqual(bodyRejected.sessions.map((row) => row.sessionId), ['h-1', 'c-1']);
});

test('peerMemberKeyOf reads only a pinned peer.memberKey', () => {
  assert.equal(fleet.peerMemberKeyOf(RELAY_ROW), `mk-${RELAY_ROW.instanceId}`);
  assert.equal(fleet.peerMemberKeyOf(machine('ctm-member-d-3456')), '');
  assert.equal(fleet.peerMemberKeyOf({ instanceId: 'x', peer: {} }), '');
  assert.equal(fleet.peerMemberKeyOf({ instanceId: 'x', peer: null }), '');
  assert.equal(fleet.peerMemberKeyOf({ instanceId: 'x' }), '');
  assert.equal(fleet.peerMemberKeyOf(null), '');
});

// — the receiver side: the op the lane runs

test('the registered op is READ-ONLY and machine-scoped, and the box serves it', () => {
  const op = routes.createFleetListOp({ callerRefusal: () => null });
  assert.equal(op.tier, 'none');
  assert.equal(op.machineScoped, true);
  // Requiring the routes module is what registers the op: the signed peer route validates the frame's
  // op against `listOps()`, so registration at load is the whole wiring.
  assert.ok(bridge.listOps().includes(routes.FLEET_LIST_OP), `listOps() must name ${routes.FLEET_LIST_OP}`);
});

test('a caller the pool does not name is refused exactly like the HTTP route (fleet_caller_refused)', async () => {
  const op = routes.createFleetListOp({
    dispatch: () => { throw new Error('a refused caller must never reach the local handler'); },
  });
  const expectRefusal = (ctx) => assert.rejects(
    op.run({ route: routes.RECENT_SESSIONS_ROUTE, query: '' }, ctx),
    (error) => {
      assert.equal(error.code, 'fleet_caller_refused');
      return true;
    },
  );
  // No caller machine on the wire at all (unsigned / unverified), and a machine this box does not
  // know as a pool member: both refused by the DEFAULT authorization, not by an injected one.
  await expectRefusal({});
  await expectRefusal({ machineInstanceId: '' });
  await expectRefusal({ machineInstanceId: 'ctm-member-x-3456' });
});

test('the READ-ONLY allowlist answers registered fleet list routes and refuses everything else', async () => {
  const op = routes.createFleetListOp({
    callerRefusal: () => null, // the caller check is proved above; this isolates the route allowlist
    dispatch: () => { throw new Error('a refused route must never reach the local handler'); },
  });
  const refuse = (route) => assert.rejects(op.run({ route, query: '' }, {}), (error) => {
    assert.equal(error.code, 'fleet_route_unknown');
    return true;
  });
  await refuse('POST /api/recent-sessions'); // right path, wrong method
  await refuse('/api/recent-sessions'); // no method
  await refuse('GET /api/hub-bridge/peer');
  await refuse('GET /api/memda/config');
  await refuse('GET /api/recent-sessions/../hub-bridge/peer');
  await refuse('');
  await refuse(undefined);

  // The allowlist is exactly the registered map, and each key maps to its own pathname.
  assert.equal(routes.fleetRoutePathOf(routes.RECENT_SESSIONS_ROUTE), '/api/recent-sessions');
  assert.equal(routes.fleetRoutePathOf(routes.SESSION_SEARCH_ROUTE), '/api/sessions/search');
  assert.equal(routes.fleetRoutePathOf('GET /api/nope'), '');
});

test('the op runs the SAME handler with owner=self and the route-level params stripped', async () => {
  const seen = [];
  const dispatch = (req, res, url) => {
    seen.push({ method: req.method, pathname: url.pathname, search: url.search });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      sessions: [{ sessionId: 'self-1' }],
      total: 1,
      owner: url.searchParams.get('owner'),
      scope: url.searchParams.get('scope'),
      machine: url.searchParams.get('machine'),
      token: url.searchParams.get('token'),
    }));
  };
  const op = routes.createFleetListOp({ callerRefusal: () => null, dispatch });
  const result = await op.run(
    { route: routes.RECENT_SESSIONS_ROUTE, query: '?scope=fleet&machine=ctm-member-b-3456&token=ctmpool1_pool.secret&limit=7' },
    { machineInstanceId: 'ctm-member-b-3456' },
  );

  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].pathname, '/api/recent-sessions');
  assert.equal(seen[0].search, '?limit=7&owner=self');
  assert.equal(result.route, routes.RECENT_SESSIONS_ROUTE);
  assert.equal(result.status, 200);
  const body = JSON.parse(result.text);
  assert.equal(body.owner, 'self');
  assert.equal(body.scope, null);
  assert.equal(body.machine, null);
  assert.equal(body.token, null);
});

test('a local handler that throws is a named failure, never a silent empty list', async () => {
  const op = routes.createFleetListOp({
    callerRefusal: () => null,
    dispatch: () => { throw new Error('reader exploded'); },
  });
  await assert.rejects(
    op.run({ route: routes.RECENT_SESSIONS_ROUTE, query: '' }, {}),
    (error) => {
      assert.equal(error.code, 'fleet_local_failed');
      assert.match(error.message, /reader exploded/);
      return true;
    },
  );
});

// part 3 — the PROBE: a relay-only member is proved over the same signed lane, so the row can
// read `reachable` and `isDialable` lets the fleet fan-out dial it at all (lib/fleet-session-lists.js
// `mergeMemberLists` skips every row that is not `reachable`).

/** A member reachable only over the relay: no url, no LAN pin, only the key + a relay origin. */
function probeRelayOnlyRow(instanceId = 'ctm-member-b-3456') {
  return {
    instanceId,
    displayName: `box-${instanceId}`,
    url: '',
    urls: [],
    lanTls: {},
    peer: { memberKey: `mk-${instanceId}`, relayOrigins: [`https://${instanceId}.r.example.test`] },
  };
}

/** A pool-header dial that must never happen in these tests: it fails loudly if the lane is skipped. */
function noPoolHeaderDial() {
  return () => { throw new Error('the pool-header lane must not be dialled for this row'); };
}

test('probe: a relay-only keyed row is proved over the signed lane and reads reachable', async () => {
  const row = probeRelayOnlyRow();
  const calls = [];
  const proof = await probeAgent._probeMachineManifest(row, {
    peerProbe: async (machine, options) => {
      calls.push({ machine, options });
      return { ok: true, instanceId: row.instanceId, displayName: row.displayName, url: '' };
    },
    fetchImpl: noPoolHeaderDial(),
  });

  assert.equal(calls.length, 1, 'exactly one dial, and it was the lane');
  assert.equal(calls[0].machine, row, 'the lane is handed the row itself');
  // The lane's `ping` answers identity only, so no manifest block is invented for it — and `url` stays
  // the row's own (never the relay origin), which is what keeps the sweep's re-point rule a no-op.
  assert.deepEqual(proof, {
    ok: true,
    instanceId: row.instanceId,
    displayName: row.displayName,
    host: null,
    build: null,
    hub: null,
    url: '',
  });
});

test('probe: a lane that refuses, answers for another box, or throws falls back to the dial list', async () => {
  const row = probeRelayOnlyRow();
  const lanes = [
    async () => ({ ok: false, code: 'machine_unreachable', error: 'peer_unreachable' }),
    async () => ({ ok: true, instanceId: 'ctm-someone-else-3456' }),
    async () => { throw new Error('the lane exploded'); },
  ];
  for (const peerProbe of lanes) {
    // `fetchImpl` throws, so "fell through" is observable as the dial list's own failure — and it
    // proves the probe never reports `reachable` on a lane that did not prove the row.
    const proof = await probeAgent._probeMachineManifest(row, { peerProbe, fetchImpl: noPoolHeaderDial() });
    assert.equal(proof.ok, false);
    assert.equal(proof.code, 'machine_unreachable');
  }
});

test('probe: a relay-only row that pins NO key never rides the signed lane', async () => {
  const seen = [];
  const peerProbe = async (machine) => { seen.push(machine.instanceId); return { ok: true, instanceId: machine.instanceId }; };
  const options = { peerProbe, fetchImpl: noPoolHeaderDial() };

  // A relay-only row that pins no key has no identity for the lane to prove, so the lane is never
  // dialled for it (the rule every keyed-row case below still obeys).
  const keyless = { ...probeRelayOnlyRow('ctm-member-c-3456'), peer: { relayOrigins: ['https://c.r.example.test'] } };
  assert.equal((await probeAgent._probeMachineManifest(keyless, options)).ok, false);

  assert.deepEqual(seen, [], 'the lane was never dialled for a keyless row');
});

test('probe: the pool wires the dialer onto the registry state the probe reads', () => {
  // The probe part must never require lib/hub-bridge-peer.js (a `lib/**` cycle the dependency lint
  // refuses), so the wiring is the ONE line lib/hub-bridge-peer.js runs at load. Requiring that module
  // is the whole wiring, and this test is what notices if the binding is ever dropped.
  require('../lib/hub-bridge-peer');
  const state = require('../lib/machine-registry/state');
  assert.equal(typeof state.peerProbe, 'function', 'lib/hub-bridge-peer.js binds the lane dialer');
  assert.equal(typeof registry.probeMachinesOnce, 'function', 'the sweep the probe runs on is the registry\'s own');
});

// The signed lane is a
// PATH, not a relay-only last resort.
// The defect: `_probeMachineManifest` reached the signed lane ONLY for a row with a pinned key
// and NO direct address. A member with a STALE LAN address plus a working relay therefore never
// reached it — the direct walk failed (EHOSTDOWN / ECONNREFUSED / timeout) and the row read
// `machine_unreachable`, which drops it from every fleet fan-out (`isDialable`). The fix makes the lane
// the LAST step of the direct walk too: no success, NO HTTP answer at all, no pin mismatch, a pinned
// key and a lane ⇒ one signed attempt. The lane's `ping` is READ-ONLY and identity-only, so this
// post-failure attempt can never run anything twice.

/** A KEYED row with a direct (non-loopback) address — the stale-LAN case is about. */
function keyedDirectRow(instanceId = 'ctm-member-e-3456') {
  return {
    instanceId,
    displayName: `box-${instanceId}`,
    url: `http://${instanceId}.lan.invalid:3456`,
    urls: [],
    lanTls: {},
    peer: { memberKey: `mk-${instanceId}`, relayOrigins: [`https://${instanceId}.r.example.test`] },
  };
}

/** A manifest fetch double that REJECTS with a pre-wire transport code: no HTTP answer, no mismatch. */
function deadDirectDial(code = 'EHOSTDOWN') {
  const calls = [];
  const fn = async (url) => { calls.push(url); throw Object.assign(new Error(code), { code }); };
  fn.calls = calls;
  return fn;
}

/** A manifest fetch double that answers `instanceId` for a manifest read and 404s everything else. */
function manifestFetchFor(instanceId) {
  return async (url) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/sync/manifest') return { ok: true, status: 200, json: async () => ({ manifest: { instanceId } }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

/** A `peerProbe` double that records each call; `answer(machine)` decides the lane's reply. */
function peerProbeRecorder(answer) {
  const calls = [];
  const fn = async (machine, options) => { calls.push({ machine, options }); return answer(machine); };
  fn.calls = calls;
  return fn;
}

test('a keyed row whose direct dial never answers falls back to the signed lane and reads reachable', async () => {
  const row = keyedDirectRow('ctm-member-e-3456');
  const peerProbe = peerProbeRecorder((machine) => ({ ok: true, instanceId: machine.instanceId, displayName: machine.displayName, url: '' }));
  const fetchImpl = deadDirectDial('EHOSTDOWN');

  const proof = await probeAgent._probeMachineManifest(row, { peerProbe, fetchImpl });

  assert.ok(fetchImpl.calls.length >= 1, 'the direct address(es) were dialled first');
  assert.equal(peerProbe.calls.length, 1, 'the client dial failed with no answer, so the lane was tried once');
  assert.deepEqual(proof, {
    ok: true,
    instanceId: row.instanceId,
    displayName: row.displayName,
    host: null,
    build: null,
    hub: null,
    url: '',
  });
});

test('a direct address that answers is probed with NO signed-lane call (LAN unchanged)', async () => {
  const row = keyedDirectRow('ctm-member-f-3456');
  const peerProbe = peerProbeRecorder(() => { throw new Error('the lane must not be consulted when the LAN answered'); });

  const proof = await probeAgent._probeMachineManifest(row, { peerProbe, fetchImpl: manifestFetchFor(row.instanceId) });

  assert.equal(proof.ok, true);
  assert.equal(proof.instanceId, row.instanceId);
  assert.equal(peerProbe.calls.length, 0, 'the LAN answered, so the lane is never dialled');
});

test('an answer for another box reads machine_identity_mismatch on either path', async () => {
  // (1) the DIRECT address answers with SOMEONE ELSE'S identity → mismatch, and no signed fallback.
  const row = keyedDirectRow('ctm-member-g-3456');
  const peerProbe = peerProbeRecorder(() => { throw new Error('a direct identity mismatch must not reach the lane'); });
  const direct = await probeAgent._probeMachineManifest(row, { peerProbe, fetchImpl: manifestFetchFor('ctm-someone-else-3456') });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'machine_identity_mismatch', 'a direct answer is a definite verdict');
  assert.equal(peerProbe.calls.length, 0, 'no signed fallback after a direct answer');

  // (2) the DIRECT dial never answers, and the SIGNED lane answers for another box → mismatch.
  const row2 = keyedDirectRow('ctm-member-h-3456');
  const peerProbe2 = peerProbeRecorder(() => ({ ok: true, instanceId: 'ctm-someone-else-3456' }));
  const fallback = await probeAgent._probeMachineManifest(row2, { peerProbe: peerProbe2, fetchImpl: deadDirectDial('EHOSTDOWN') });
  assert.equal(fallback.ok, false);
  assert.equal(fallback.code, 'machine_identity_mismatch', 'the signed lane answered for a box that is not this row');
  assert.equal(peerProbe2.calls.length, 1);
});

test('a direct pin mismatch stays the verdict, and a keyless row never rides the lane', async () => {
  // A pinned leaf mismatch is a DEFINITE verdict: the lane is not consulted.
  const url = 'https://ctm-member-i-3456.lan.invalid:3656';
  const pinned = {
    ...keyedDirectRow('ctm-member-i-3456'),
    url, urls: [url], lanTls: { fingerprint: '1'.repeat(64), urls: [url] },
  };
  const peerProbe = peerProbeRecorder(() => { throw new Error('a pin mismatch is a definite verdict — never the lane'); });
  const tlsMismatch = async (dial) => {
    const { pathname } = new URL(dial);
    if (pathname === '/api/sync/manifest') {
      throw Object.assign(new Error('machine_tls_pin_mismatch'), {
        code: 'machine_tls_pin_mismatch', presentedSpki: 'a1'.repeat(32), presentedFingerprint: 'b2'.repeat(32),
      });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const verdict = await probeAgent._probeMachineManifest(pinned, { peerProbe, fetchImpl: tlsMismatch });
  assert.equal(verdict.code, 'machine_tls_pin_mismatch', 'a pin mismatch is sticky, never erased by a fallback');
  assert.equal(peerProbe.calls.length, 0, 'a pin mismatch is a definite verdict — no signed fallback');

  // A row with NO pinned peer key is never probed over the signed lane, even when its direct dial dies.
  const keyless = { ...keyedDirectRow('ctm-member-j-3456'), peer: { relayOrigins: ['https://j.r.example.test'] } };
  const seen = peerProbeRecorder(() => ({ ok: true, instanceId: keyless.instanceId }));
  const keylessVerdict = await probeAgent._probeMachineManifest(keyless, { peerProbe: seen, fetchImpl: deadDirectDial('EHOSTDOWN') });
  assert.equal(keylessVerdict.ok, false);
  assert.equal(seen.calls.length, 0, 'a keyless row has no identity for the lane to prove');
});

test('a relay-only row tries the signed lane exactly once — never twice when the direct walk also fails', async () => {
  const row = probeRelayOnlyRow('ctm-member-k-3456');
  const peerProbe = peerProbeRecorder(() => ({ ok: false, code: 'machine_unreachable', error: 'peer_unreachable' }));

  const verdict = await probeAgent._probeMachineManifest(row, { peerProbe, fetchImpl: deadDirectDial('EHOSTDOWN') });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'machine_unreachable');
  assert.equal(peerProbe.calls.length, 1, 'step 1 ran the lane; step 3 must not run it a second time');
});

