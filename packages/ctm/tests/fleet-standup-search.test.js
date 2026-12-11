'use strict';

// @test-inputs: ../lib/fleet-session-lists.js ../lib/fleet-session-list-routes.js ../lib/standup-search-adapter.js ../lib/session-context-locator.js ../public/js/session-search-utils.js

// The FUNCTION-LEVEL fleet search the standup deep-search route calls
// (`searchFleet`), and the adapter's provenance pass-through.
//
// A box-owned history hit is returned in `history` stamped with `machine`/`machineName`.
// Without `scope` the standup response is deep-equal to today's (no new keys at all).
// A box hit whose id matches a box card in the standup snapshot lands in `active`
//         (`partitionSearchResults` already resolves it, because the stamped row keeps its id).
//
// Every transport is injected and every deadline is a FAKE timer whose callback the test fires, so
// "a member that never answered is `timeout`" is proved causally — no assertion reads a wall clock.

const test = require('node:test');
const assert = require('node:assert/strict');

const fleet = require('../lib/fleet-session-lists');
// Registers the search route spec into FLEET_LIST_ROUTES at module load — the spec `searchFleet`
// resolves its rowId/limitOf/select from (requiring it here is what the server does transitively
// through lib/api/sessions.js).
const fleetRoutes = require('../lib/fleet-session-list-routes');
const adapter = require('../lib/standup-search-adapter');
const SessionSearchUtils = require('../public/js/session-search-utils.js');

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

const SELF = { instanceId: 'ctm-self', displayName: 'hub-host' };

function machine(instanceId, { health = 'reachable', enabled = true } = {}) {
  return { instanceId, displayName: `box-${instanceId}`, url: `http://${instanceId}.example:3456`, enabled, health };
}

/** A `forwardMachineHttp`-shaped success carrying the search route's own `results` array. */
function okSearch(rows) {
  return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ results: rows }) };
}

/** Records every outbound request; `respond(machine, request)` decides the answer. */
function recorder(respond) {
  const requests = [];
  const forward = (request) => {
    requests.push(request);
    return Promise.resolve(respond(request.machine, request));
  };
  forward.requests = requests;
  return forward;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Injected clock: scheduling is recorded, never performed, so the deadline is fired by hand. */
function fakeTimers() {
  const queue = new Map();
  let seq = 0;
  return {
    queueSize() { return queue.size; },
    fire() {
      const [id] = [...queue.keys()];
      if (id === undefined) return false;
      const entry = queue.get(id);
      queue.delete(id);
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

/** The fleet deps the route flow and `searchFleet` share, all injected (no network, no DB). */
function searchDeps(overrides = {}) {
  return {
    machineRows: () => [machine('box-a'), machine('box-b'), machine('box-off', { enabled: false })],
    localIdentity: () => ({ ...SELF }),
    // This hub's lineage — a box row owned by one of these is a copy of OUR session.
    localOwnerIds: () => new Set(['ctm-self-old']),
    lastGood: fleet.createFleetLastGood(),
    ...fakeTimers(),
    deadlineMs: 2_000,
    ...overrides,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function flushAll(times = 4) {
  for (let i = 0; i < times; i += 1) await flush();
}

// ---------------------------------------------------------------------------------------------
// searchFleet: merge, dedup, provenance, machines, partial
// ---------------------------------------------------------------------------------------------

test('searchFleet: resolves the search route spec lib/fleet-session-list-routes.js registers', () => {
  assert.equal(fleet.FLEET_LIST_ROUTES[fleetRoutes.SESSION_SEARCH_ROUTE], fleetRoutes.sessionSearchSpec,
    'the map lookup searchFleet uses is the registered spec object');
  assert.equal(fleetRoutes.SESSION_SEARCH_ROUTE, 'GET /api/sessions/search');
});

test('searchFleet merges the local hits with the box hits in search-spec order, deduped and stamped', async () => {
  const timers = fakeTimers();
  const late = deferred();
  const forward = recorder((box) => (box.instanceId === 'box-a'
    ? okSearch([
      { sessionId: 'a-1', ownerInstanceId: 'box-a', title: 'A own' },
      { sessionId: 'h-1', ownerInstanceId: 'box-a', title: 'A copy of a hub row' },
      { sessionId: 'z-copy', ownerInstanceId: 'ctm-self-old', title: 'A copy of OUR session' },
    ])
    : late.promise));
  const localResult = {
    results: [{ sessionId: 'h-1', title: 'hub row 1' }, { sessionId: 'h-2', title: 'hub row 2' }],
    total: 2,
    sources: { messages: 1 },
  };
  const seen = [];
  const localSearch = (query, options) => { seen.push({ query, options }); return Promise.resolve(localResult); };

  const pending = fleet.searchFleet(localSearch, 'parser', { limit: 60, includeSemantic: false }, searchDeps({ forward, ...timers }));
  await flushAll();
  assert.equal(forward.requests.length, 2, 'an undialable member (box-off) is never dialled');
  assert.equal(timers.queueSize(), 1, 'exactly one deadline for the whole fan-out');
  assert.equal(timers.fire(), true, 'box-b never answers: the deadline is what settles this');
  const out = await pending;

  assert.deepEqual(seen, [{ query: 'parser', options: { limit: 60, includeSemantic: false } }],
    'the caller\'s query and options reach the local search untouched');

  // The merged order is the search route's own comparator over the deduped union, then the
  // search spec's own clamp.
  const union = [...localResult.results, { sessionId: 'a-1', ownerInstanceId: 'box-a', title: 'A own' }];
  const expected = union.sort(SessionSearchUtils.compareSearchHits).slice(0, 60).map((row) => row.sessionId);
  assert.deepEqual(out.results.map((row) => row.sessionId), expected);
  assert.deepEqual(out.results.map((row) => row.sessionId), ['a-1', 'h-1', 'h-2']);

  // The hub's own row wins the id; a box's copy of OUR session never enters the answer.
  assert.equal(out.results.filter((row) => row.sessionId === 'h-1').length, 1);
  assert.equal(out.results.find((row) => row.sessionId === 'h-1').title, 'hub row 1');
  assert.equal(out.results.some((row) => row.sessionId === 'z-copy'), false);

  // Every surviving box row is a NEW object stamped with its provenance; local rows are the
  // same objects, unstamped.
  const boxRow = out.results.find((row) => row.sessionId === 'a-1');
  assert.equal(boxRow.machine, 'box-a');
  assert.equal(boxRow.machineName, 'box-box-a');
  assert.equal('machine' in localResult.results[0], false, 'no local row was mutated');

  // The local envelope survives, `total` follows the merged length, self is first.
  assert.equal(out.total, 3);
  assert.deepEqual(out.sources, { messages: 1 });
  assert.deepEqual(out.machines, [
    { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 2 },
    { machine_id: 'box-a', machine_name: 'box-box-a', status: 'ok', count: 3 },
    { machine_id: 'box-b', machine_name: 'box-box-b', status: 'timeout', count: 0 },
    { machine_id: 'box-off', machine_name: 'box-box-off', status: 'skipped', count: 0, reason: 'disabled', detail: 'disabled' },
  ]);
  assert.equal(out.partial, true, 'partial iff any member is not ok');
  assert.equal('as_of' in out.machines[2], false, 'search is never served stale');

  // Every forwarded leg is a plain read of the box's OWN rows — no scope, owner=self.
  for (const request of forward.requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.pathname, '/api/sessions/search');
    const params = new URLSearchParams(request.search);
    assert.equal(params.get('scope'), null, 'a forwarded leg never says scope');
    assert.equal(params.get('owner'), 'self');
    assert.equal(params.get('q'), 'parser');
    assert.equal(params.get('limit'), '60');
  }
  assert.equal(timers.queueSize(), 0, 'the deadline was cleared on settle — no leaked timer');
});

test('searchFleet: the merged slice uses the search spec\'s own 1..100 clamp, defaulting to 50', async () => {
  const rows = Array.from({ length: 130 }, (_, i) => ({ sessionId: `s-${String(i).padStart(3, '0')}` }));
  const localSearch = () => Promise.resolve({ results: rows.slice() });
  const forward = recorder(() => okSearch([]));

  const over = await fleet.searchFleet(localSearch, 'q', { limit: 500 }, searchDeps({ forward, ...fakeTimers() }));
  assert.equal(over.results.length, 100, 'the search spec clamps the merged slice to 100');
  assert.equal(new URLSearchParams(forward.requests[0].search).get('limit'), '500',
    'the caller\'s own limit rides along — the box clamps its own top-N');
  assert.equal('total' in over, false, 'no total on the local result -> none on the merged one');

  const before = forward.requests.length;
  const fallback = await fleet.searchFleet(localSearch, 'q', {}, searchDeps({ forward, ...fakeTimers() }));
  assert.equal(fallback.results.length, 50, 'a missing limit is the search spec\'s default 50');
  assert.equal(new URLSearchParams(forward.requests[before].search).get('limit'), null,
    'no limit asked for -> none forwarded (the box applies its own default)');
});

test('searchFleet: the pool kill switch returns the local result untouched, and dials nothing', async () => {
  const forward = recorder(() => okSearch([{ sessionId: 'a-1' }]));
  const localResult = { results: [{ sessionId: 'h-1' }], total: 1 };
  const out = await fleet.searchFleet(() => Promise.resolve(localResult), 'parser', { limit: 10 },
    searchDeps({ forward, env: { CTM_SESSION_CONTEXT_POOL: '0' } }));

  assert.equal(out, localResult, 'the SAME object, not a merged copy');
  assert.equal(forward.requests.length, 0, 'the kill switch stops the fan-out itself');
});

test('searchFleet: a local search that rejects (or throws) propagates — the adapter owns degraded', async () => {
  const forward = recorder(() => okSearch([]));
  await assert.rejects(
    () => fleet.searchFleet(() => Promise.reject(new Error('engine exploded')), 'x', {}, searchDeps({ forward, ...fakeTimers() })),
    /engine exploded/,
  );
  await assert.rejects(
    () => fleet.searchFleet(() => { throw new Error('engine threw'); }, 'x', {}, searchDeps({ forward, ...fakeTimers() })),
    /engine threw/,
  );
});

test('searchFleet: a hub with no dialable member still answers locally (self-only machines)', async () => {
  const localResult = { results: [{ sessionId: 'h-1' }], total: 1 };
  const out = await fleet.searchFleet(() => Promise.resolve(localResult), 'parser', {},
    searchDeps({ machineRows: () => [machine('ctm-self')], ...fakeTimers() }));

  assert.deepEqual(out.results.map((row) => row.sessionId), ['h-1']);
  assert.equal(out.partial, false);
  assert.deepEqual(out.machines, [{ machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 1 }]);
});

// ---------------------------------------------------------------------------------------------
// The active partition — the adapter keeps provenance
// ---------------------------------------------------------------------------------------------

function snapshotWith(cards) {
  return { revision: 'rev-7', sessions: cards };
}

async function standupResponseFor(engineResult, snapshot) {
  return adapter.buildStandupSearchResponse({
    query: 'parser',
    snapshot: snapshot || snapshotWith([]),
    searchFn: () => Promise.resolve(engineResult),
    limit: 60,
  });
}

test('a box history hit keeps machine/machineName, and machines/partial pass through', async () => {
  const res = await standupResponseFor({
    results: [
      { sessionId: 'remote-1', title: 'On the box', machine: 'box-a', machineName: 'Box A' },
      { sessionId: 'local-1', title: 'Here' },
    ],
    sources: { messages: 2 },
    machines: [
      { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 1 },
      { machine_id: 'box-a', machine_name: 'Box A', status: 'ok', count: 1 },
    ],
    partial: false,
  });

  const remote = res.history.find((row) => row.sessionId === 'remote-1');
  assert.ok(remote, 'a box row that is not in the snapshot is a history row');
  assert.equal(remote.machine, 'box-a');
  assert.equal(remote.machineName, 'Box A');
  assert.equal('machine' in res.history.find((row) => row.sessionId === 'local-1'), false,
    'a local row carries no provenance keys at all');
  assert.deepEqual(res.machines, [
    { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 1 },
    { machine_id: 'box-a', machine_name: 'Box A', status: 'ok', count: 1 },
  ]);
  assert.equal(res.partial, false);
});

test('a box hit whose id matches a box card in the snapshot partitions into `active`', async () => {
  const res = await standupResponseFor({
    results: [{ sessionId: 'box-sess-1', machine: 'box-a', machineName: 'Box A', _matchSnippet: 'parser' }],
    machines: [{ machine_id: 'box-a', machine_name: 'Box A', status: 'timeout', count: 0 }],
    partial: true,
  }, snapshotWith([{ id: 'box-sess-1', title: 'Box session', machine: 'box-a', machineName: 'Box A' }]));

  assert.equal(res.active.length, 1, 'the snapshot card resolves the stamped box row');
  assert.equal(res.active[0].id, 'box-sess-1');
  assert.equal(res.history.length, 0, 'it is not ALSO a history row');
  assert.equal(res.partial, true, 'the client can still name the box that did not answer');
});

test('a non-fleet engine result produces today\'s response, with no new keys', async () => {
  const engineResult = { results: [{ sessionId: 'x-1', title: 'X' }], sources: { message: 1 }, ftsLagAlert: true };
  const res = await standupResponseFor(engineResult);

  assert.deepEqual(res, {
    query: 'parser',
    revision: 'rev-7',
    active: [],
    history: [{
      id: 'x-1',
      sessionId: 'x-1',
      provisionalId: undefined,
      agentSessionId: undefined,
      agentSessionIds: [],
      rank: 0,
      title: 'X',
      aiTitle: 'X',
      displayTitle: 'X',
      firstMessage: '',
      project: '',
      projectEntry: '',
      cwd: '',
      gitBranch: '',
      agent: '',
      fileSize: 0,
      userMsgCount: 0,
      modifiedAt: '',
      matchField: '',
      matchSnippet: '',
      score: 0,
    }],
    sources: { message: 1 },
    ftsLagAlert: true,
    degraded: false,
  });
  assert.deepEqual(Object.keys(res).sort(),
    ['active', 'degraded', 'ftsLagAlert', 'history', 'query', 'revision', 'sources'],
    'no machines/partial key is invented for a non-fleet engine result');
});

test('shapeHistoryResult: provenance keys are omitted entirely when the row has none', () => {
  assert.equal('machine' in adapter.shapeHistoryResult({ sessionId: 'a' }, 0), false);
  assert.equal('machineName' in adapter.shapeHistoryResult({ sessionId: 'a' }, 0), false);
  const stamped = adapter.shapeHistoryResult({ sessionId: 'a', machine: 'box-a', machineName: 'Box A' }, 3);
  assert.equal(stamped.machine, 'box-a');
  assert.equal(stamped.machineName, 'Box A');
  assert.equal(stamped.rank, 3);
});
