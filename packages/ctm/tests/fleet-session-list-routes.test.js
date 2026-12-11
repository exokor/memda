'use strict';

// @test-inputs: ../lib/fleet-session-list-routes.js ../lib/fleet-session-lists.js ../lib/recent-session-catalog-response.js ../public/js/session-search-utils.js

// The two session-list route specs. Every transport is injected and every deadline is a
// FAKE timer whose callback must be fired by the test — no assertion reads a wall clock.
//
// The recent spec's fan-out end to end; the search spec's merged order equals
// single-DB order. The fixtures here are deliberately local copies of the ones in
// tests/fleet-session-lists.test.js (a test file never imports another test file).

const test = require('node:test');
const assert = require('node:assert/strict');

const fleet = require('../lib/fleet-session-lists');
const routes = require('../lib/fleet-session-list-routes');
const SessionSearchUtils = require('../public/js/session-search-utils.js');

// ---------------------------------------------------------------------------------------------
// fixtures (copied from tests/fleet-session-lists.test.js — see that file for the rationale)
// ---------------------------------------------------------------------------------------------

function machine(instanceId, { health = 'reachable', enabled = true, displayName = `box-${instanceId}` } = {}) {
  return { instanceId, displayName, url: `http://${instanceId}.example:3456`, enabled, health };
}

/** A `forwardMachineHttp`-shaped success carrying `rows` under `rowsKey`. */
function okList(rows, rowsKey = 'sessions') {
  return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ [rowsKey]: rows }) };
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

/**
 * Injected clock: records `{ fn, ms }` instead of scheduling, so "settles early" is proved causally
 * (the deadline callback never ran) and a leaked timer shows up as a non-empty queue.
 */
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
    // This hub's own lineage (an old id of this same hub); SELF.instanceId is always added.
    localOwnerIds: () => new Set(['ctm-self-old']),
    // A FRESH stale cache per test: the production default is module-level shared state.
    lastGood: fleet.createFleetLastGood(),
    ...fakeTimers(),
    deadlineMs: 2_000,
    ...overrides,
  };
}

const fleetRecentUrl = (qs = 'scope=fleet&limit=200') => new URL(`http://hub.example/api/recent-sessions?${qs}`);

// ---------------------------------------------------------------------------------------------
// The recent spec
// ---------------------------------------------------------------------------------------------

test('hub 2 local + box A 2 owned + 1 hub copy -> 4 rows by activityMs, copy absent, box rows stamped', async () => {
  const boxRows = [
    { sessionId: 'a-1', ownerInstanceId: 'box-a', lastMessageAt: 30, title: 'A one' },
    { sessionId: 'h-copy', ownerInstanceId: 'ctm-self', lastMessageAt: 25, title: "A's copy of one of OUR sessions" },
    { sessionId: 'a-2', ownerInstanceId: 'box-a', lastMessageAt: 10, title: 'A two' },
  ];
  const forward = recorder(() => okList(boxRows));
  const res = fakeRes();
  const local = localJson({
    sessions: [
      { sessionId: 'h-1', lastMessageAt: 40, title: 'hub one' },
      { sessionId: 'h-2', lastMessageAt: 5, title: 'hub two' },
    ],
    total: 2,
  });

  await fleet.fleetRouted(routes.RECENT_SESSIONS_ROUTE, local, routes.recentSessionsSpec, routeDeps({
    forward,
    machineRows: () => [machine('box-a')],
  }))({ headers: {} }, res, fleetRecentUrl());

  assert.equal(res.state.status, 200, "the local leg's status, 2xx");
  assert.equal(res.state.headers['Content-Type'], 'application/json');
  const body = res.json();

  // activityMs desc over the deduped union — 40, 30, 10, 5.
  assert.deepStrictEqual(body.sessions.map((row) => row.sessionId), ['h-1', 'a-1', 'a-2', 'h-2']);
  assert.equal(body.total, 4, 'the local total is rewritten to the merged length');

  // The box row naming OUR lineage is a copy — dropped, never rendered as the box's.
  assert.equal(body.sessions.some((row) => row.sessionId === 'h-copy'), false);
  // Every surviving box row carries its provenance.
  const boxed = body.sessions.filter((row) => row.sessionId.startsWith('a-'));
  assert.deepStrictEqual(boxed.map((row) => [row.machine, row.machineName]),
    [['box-a', 'box-box-a'], ['box-a', 'box-box-a']]);
  // ...and the local rows are handed back as they came (no machine key invented).
  assert.equal(body.sessions.find((row) => row.sessionId === 'h-1').machine, undefined);

  // The envelope, self first.
  assert.deepStrictEqual(body.machines, [
    { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 2 },
    { machine_id: 'box-a', machine_name: 'box-box-a', status: 'ok', count: 3 },
  ]);
  assert.equal('partial' in body, true);
  assert.equal(body.partial, false, 'every member answered ok');

  // One leg, no scope, owner=self, the caller's limit preserved.
  assert.equal(forward.requests.length, 1);
  assert.equal(forward.requests[0].pathname, '/api/recent-sessions');
  assert.equal(forward.requests[0].search, '?limit=200&owner=self');
});

test('a member that does not answer is NAMED in machines and flips partial (never an empty silence)', async () => {
  const forward = recorder(() => ({ ok: false, code: 'machine_unreachable', error: 'timeout' }));
  const res = fakeRes();
  await fleet.fleetRouted(routes.RECENT_SESSIONS_ROUTE, localJson({ sessions: [{ sessionId: 'h-1', lastMessageAt: 40 }], total: 1 }),
    routes.recentSessionsSpec, routeDeps({ forward, machineRows: () => [machine('box-a')] }))({ headers: {} }, res, fleetRecentUrl());

  const body = res.json();
  assert.deepStrictEqual(body.sessions.map((row) => row.sessionId), ['h-1'], 'the local rows are still served');
  assert.deepStrictEqual(body.machines, [
    { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 1 },
    { machine_id: 'box-a', machine_name: 'box-box-a', status: 'timeout', count: 0 },
  ]);
  assert.equal(body.partial, true);
});

test('the recent limitOf is the route\'s own shape, so ?limit=200 slices where the single machine does', async () => {
  const rows = [];
  for (let i = 0; i < 6; i += 1) rows.push({ sessionId: `a-${i}`, ownerInstanceId: 'box-a', lastMessageAt: 100 - i });
  const forward = recorder(() => okList(rows));
  const res = fakeRes();
  await fleet.fleetRouted(routes.RECENT_SESSIONS_ROUTE, localJson({ sessions: [] }), routes.recentSessionsSpec,
    routeDeps({ forward, machineRows: () => [machine('box-a')] }))({ headers: {} }, res, fleetRecentUrl('scope=fleet&limit=3'));

  assert.deepStrictEqual(res.json().sessions.map((row) => row.sessionId), ['a-0', 'a-1', 'a-2']);
  assert.equal(forward.requests[0].search, '?limit=3&owner=self');
});

// ---------------------------------------------------------------------------------------------
// The search spec
// ---------------------------------------------------------------------------------------------

test('the merged search order equals [...all].sort(compareSearchHits).slice(0, limit)', async () => {
  // Two machines whose rows INTERLEAVE tiers: box A holds a tier-1 and a tier-3 hit, box B a
  // tier-2 and a (higher-relevance) tier-3 hit, and the hub holds its own tier-2 hit.
  const boxA = [
    { sessionId: 'a-low', ownerInstanceId: 'box-a', _tier: 1, _relevance: 0 },
    { sessionId: 'a-high', ownerInstanceId: 'box-a', _tier: 3, _relevance: 0 },
  ];
  const boxB = [
    { sessionId: 'b-mid', ownerInstanceId: 'box-b', _tier: 2, _relevance: 0 },
    { sessionId: 'b-high', ownerInstanceId: 'box-b', _tier: 3, _relevance: 5 },
  ];
  const localRows = [{ sessionId: 'h-mid', _tier: 2, _relevance: 1 }];

  const forward = recorder((box) => okList(box.instanceId === 'box-a' ? boxA : boxB, 'results'));
  const res = fakeRes();
  const local = localJson({ results: localRows, total: 1, mode: 'smart' });

  await fleet.fleetRouted(routes.SESSION_SEARCH_ROUTE, local, routes.sessionSearchSpec, routeDeps({
    forward,
    machineRows: () => [machine('box-a'), machine('box-b')],
  }))({ headers: {} }, res, new URL('http://hub.example/api/sessions/search?scope=fleet&q=parser&limit=3'));

  const body = res.json();
  // The contract, computed from the same comparator over the same union — NOT a second merge rule.
  const expected = [...localRows, ...boxA, ...boxB]
    .slice()
    .sort(SessionSearchUtils.compareSearchHits)
    .slice(0, 3)
    .map((row) => row.sessionId);
  assert.deepStrictEqual(body.results.map((row) => row.sessionId), expected);
  assert.deepStrictEqual(expected, ['b-high', 'a-high', 'h-mid'], 'tier order, machines interleaved');
  assert.equal(body.total, 3);
  assert.equal(body.mode, 'smart', "the local envelope's other fields survive");
  assert.equal(body.partial, false);
  assert.deepStrictEqual(body.machines.map((entry) => entry.machine_id), ['ctm-self', 'box-a', 'box-b']);
  assert.equal(forward.requests[0].search, '?q=parser&limit=3&owner=self', 'a leg carries no scope');
  // Search hits are stamped by provenance too.
  assert.equal(body.results[0].machine, 'box-b');
  assert.equal(body.results[0].machineName, 'box-box-b');
});

test('the search spec never caches and keeps the local leg on a non-fleet request', async () => {
  assert.equal(routes.sessionSearchSpec.lastGood, false);
  const lastGood = fleet.createFleetLastGood({ now: () => 1_000 });
  const forward = recorder(() => okList([{ sessionId: 'a-1', ownerInstanceId: 'box-a', _tier: 2 }], 'results'));
  await fleet.fleetRouted(routes.SESSION_SEARCH_ROUTE, localJson({ results: [], total: 0 }), routes.sessionSearchSpec,
    routeDeps({ forward, lastGood, machineRows: () => [machine('box-a')] }))(
    { headers: {} }, fakeRes(), new URL('http://hub.example/api/sessions/search?scope=fleet&q=parser&limit=3'),
  );
  assert.equal(lastGood.get('GET /api/sessions/search\u0000box-a\u00003'), null, 'a search route stores nothing');

  // No scope at all -> the local handler runs untouched (the wrapper returns its value as-is).
  const calls = [];
  const local = (req, res, url) => { calls.push(url.search); return 'local'; };
  const outcome = await fleet.fleetRouted(routes.SESSION_SEARCH_ROUTE, local, routes.sessionSearchSpec, routeDeps({ forward }))(
    { headers: {} }, fakeRes(), new URL('http://hub.example/api/sessions/search?q=parser&limit=3'),
  );
  assert.equal(outcome, 'local');
  assert.deepStrictEqual(calls, ['?q=parser&limit=3']);
  assert.equal(forward.requests.length, 1, 'the non-fleet call fanned nothing out');
});

// ---------------------------------------------------------------------------------------------
// the specs' plain data
// ---------------------------------------------------------------------------------------------

test('limitOf: the recent spec mirrors normalizeRecentCatalogShape, the search spec the 1..100 clamp', () => {
  const url = (qs) => new URL(`http://hub.example/api/recent-sessions${qs}`);
  const recent = routes.recentSessionsSpec.limitOf;
  assert.equal(recent(url('')), 50, 'no limit -> 50');
  assert.equal(recent(url('?limit=200')), 200);
  assert.equal(recent(url('?limit=9999')), 500, 'recent clamps at MAX_RECENT_CATALOG_LIMIT');
  assert.equal(recent(url('?limit=0')), 1, 'recent floors at 1');

  const search = routes.sessionSearchSpec.limitOf;
  assert.equal(search(url('')), 50);
  assert.equal(search(url('?limit=3')), 3);
  assert.equal(search(url('?limit=0')), 50, 'a zero/absent limit is the default, exactly as the search route reads it');
  assert.equal(search(url('?limit=-5')), 1);
  assert.equal(search(url('?limit=1000')), 100, 'search clamps at 100');
  assert.equal(search(url('?limit=abc')), 50);
});

test('unfiltered / rowsKey / rowId: only a q-less recent list is cache-eligible', () => {
  const url = (qs) => new URL(`http://hub.example/api/recent-sessions${qs}`);
  assert.equal(routes.recentSessionsSpec.unfiltered(url('?scope=fleet&limit=200')), true);
  assert.equal(routes.recentSessionsSpec.unfiltered(url('?scope=fleet&q=parser')), false);
  assert.equal(routes.recentSessionsSpec.lastGood, true);
  assert.equal(routes.sessionSearchSpec.unfiltered, undefined, 'a search route is never cache-eligible');
  assert.equal(routes.recentSessionsSpec.rowsKey, 'sessions');
  assert.equal(routes.sessionSearchSpec.rowsKey, 'results');
  // `sessionId || id`, on both shapes.
  assert.equal(routes.recentSessionsSpec.rowId({ sessionId: 's1', id: 'x' }), 's1');
  assert.equal(routes.recentSessionsSpec.rowId({ id: 'x' }), 'x');
  assert.equal(routes.sessionSearchSpec.rowId({}), '');
  assert.equal(routes.recentSessionsSpec.rowId(null), '');
});

test('requiring the module fills FLEET_LIST_ROUTES, idempotently', () => {
  assert.equal(fleet.FLEET_LIST_ROUTES[routes.RECENT_SESSIONS_ROUTE], routes.recentSessionsSpec);
  assert.equal(fleet.FLEET_LIST_ROUTES[routes.SESSION_SEARCH_ROUTE], routes.sessionSearchSpec);
  assert.equal(routes.RECENT_SESSIONS_ROUTE, 'GET /api/recent-sessions');
  assert.equal(routes.SESSION_SEARCH_ROUTE, 'GET /api/sessions/search');
  const before = Object.keys(fleet.FLEET_LIST_ROUTES).length;
  routes.registerFleetListRoutes();
  routes.registerFleetListRoutes();
  assert.equal(Object.keys(fleet.FLEET_LIST_ROUTES).length, before, 're-registering adds no key');
});
