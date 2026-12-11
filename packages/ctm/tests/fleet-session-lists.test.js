'use strict';

// @test-inputs: ../lib/fleet-session-lists.js ../lib/session-context-locator.js ../lib/fleet-demand-probe.js ../lib/api/pool-replica-sessions.js

// The fleet fan-out primitive. Every transport is injected, every deadline is a FAKE timer whose
// callback must be fired by the test, and no assertion reads a wall clock:
// "settles early" is proved causally — the fake deadline callback never ran — never by comparing
// elapsed milliseconds.
//
// The census gate lives in tests/fleet-session-lists-census.test.js; the "existing
// failure set unchanged" is tests/session-context-locator.test.js itself.

const test = require('node:test');
const assert = require('node:assert/strict');

const fleet = require('../lib/fleet-session-lists');
// The demand probe's own module, so every test below runs a FRESH coalescer
// (`createDemandProbe()`) instead of the process-wide instance — the 60 s gap stamp is real state.
const demand = require('../lib/fleet-demand-probe');
// (moved here from tests/box-replica-sessions.test.js): the replica-sessions route, whose tests
// exercise it directly. The fleet leg's replica seam (`replicaSearch`) is injected as a plain
// function, so those fleet tests need no route module.
const api = require('../lib/api/pool-replica-sessions');
// (moved here from tests/box-replica-sessions.test.js): `searchFleet` reads the search route's
// spec from FLEET_LIST_ROUTES, which this module registers at load (what the server does transitively
// through lib/api/sessions.js) — the moved fleet-replica cases rely on that registration.
require('../lib/fleet-session-list-routes');

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

function machine(instanceId, { health = 'reachable', enabled = true, displayName = `box-${instanceId}` } = {}) {
  return { instanceId, displayName, url: `http://${instanceId}.example:3456`, enabled, health };
}

/** A `forwardMachineHttp`-shaped success carrying `rows` under `rowsKey`. */
function okList(rows, rowsKey = 'sessions') {
  return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ [rowsKey]: rows }) };
}

/** A fanned-out leg's parser, exactly as a route spec supplies it. */
function listParser(rowsKey = 'sessions') {
  return (result) => fleet.parseListLeg(result, { rowsKey });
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

/**
 * Injected clock: records `{ fn, ms }` instead of scheduling, so a test proves "the deadline never
 * fired" by counting callbacks, and proves "a leaked timer" by the queue being empty after settle.
 */
function fakeTimers() {
  const queue = new Map();
  let seq = 0;
  let fired = 0;
  return {
    get fired() { return fired; },
    queueSize() { return queue.size; },
    armedDelays() { return [...queue.values()].map((entry) => entry.ms); },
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
    body() { return Buffer.concat(state.chunks).toString('utf8'); },
    json() { return JSON.parse(this.body()); },
  };
}

/** The local leg of a list route: today's handler, writing JSON with `writeHead` + `end`. */
function localJson(body, status = 200, contentType = 'application/json') {
  return (req, res) => {
    res.writeHead(status, { 'Content-Type': contentType });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
}

function recentSpec(overrides = {}) {
  return {
    rowsKey: 'sessions',
    rowId: (row) => String(row.id || row.sessionId || ''),
    select: (rows, { limit }) => rows
      .slice()
      .sort((a, b) => Number(b.activityMs || 0) - Number(a.activityMs || 0))
      .slice(0, limit),
    lastGood: true,
    unfiltered: (url) => !url.searchParams.get('q') && !url.searchParams.get('search'),
    limitOf: (url) => Number(url.searchParams.get('limit')) || 50,
    ...overrides,
  };
}

const SELF = { instanceId: 'ctm-self', displayName: 'hub-host' };

function fleetUrl(extra = '') {
  return new URL(`http://hub.example/api/recent-sessions?scope=fleet&limit=50${extra}`);
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function flushAll(times = 4) {
  for (let i = 0; i < times; i += 1) await flush();
}

// ---------------------------------------------------------------------------------------------
// The deadline and the early settle
// ---------------------------------------------------------------------------------------------

test('one member answers, one never — settle at the injected deadline, and a late answer changes nothing', async () => {
  const late = deferred();
  const forward = recorder((box) => (box.instanceId === 'box-a' ? okList([{ id: 'a1' }]) : late.promise));
  const timers = fakeTimers();
  const pending = fleet.fanOutMembers([machine('box-a'), machine('box-b')], {
    pathname: '/api/recent-sessions',
    search: '?limit=50&owner=self',
    parse: listParser(),
  }, { forward, ...timers, deadlineMs: 2_000 });

  await flushAll();
  assert.equal(forward.requests.length, 2, 'one request per member, both in flight at once');
  assert.equal(timers.queueSize(), 1, 'exactly one deadline for the whole fan-out');
  assert.deepEqual(timers.armedDelays(), [2_000], 'armed at the injected deadline');

  assert.equal(timers.fire(), true);
  const result = await pending;
  assert.equal(result.statuses.get('box-a'), 'ok');
  assert.equal(result.statuses.get('box-b'), 'timeout', 'a member still pending at the deadline is timeout');
  assert.deepEqual(result.lists.map((list) => list.machine_id), ['box-a']);
  assert.equal(result.counts.get('box-a'), 1);
  assert.equal(result.counts.has('box-b'), false);
  assert.equal(timers.queueSize(), 0, 'the deadline was cleared on settle — no leaked timer');

  // The straggler finally answers, AFTER the settle.
  late.resolve(okList([{ id: 'b1' }]));
  await flushAll();
  assert.equal(result.statuses.get('box-b'), 'timeout', 'a late answer never rewrites the result');
  assert.equal(result.lists.length, 1);
  assert.equal(result.counts.size, 1);
});

test('both members answering settles before the deadline — the fake deadline callback never ran', async () => {
  const forward = recorder((box) => okList([{ id: `${box.instanceId}-1` }]));
  const timers = fakeTimers();
  const result = await fleet.fanOutMembers([machine('box-a'), machine('box-b')], {
    pathname: '/api/recent-sessions',
    search: '?limit=50',
    parse: listParser(),
  }, { forward, ...timers, deadlineMs: 2_000 });

  assert.equal(timers.queueSize(), 0, 'the deadline was cleared when the last member answered');
  assert.equal(timers.fired, 0, 'causal proof: the deadline callback was never invoked (no wall clock)');
  assert.deepEqual([...result.statuses.values()], ['ok', 'ok']);
  assert.equal(result.lists.length, 2);
});

// ---------------------------------------------------------------------------------------------
// The request-shape rules
// ---------------------------------------------------------------------------------------------

test('isFleetRequest is true only for a local, pool-enabled, never-forwarded scope=fleet read', () => {
  const req = (headers = {}) => ({ headers });
  const url = (qs) => new URL(`http://hub.example/api/recent-sessions${qs}`);

  assert.equal(fleet.isFleetRequest(req(), url('?scope=fleet'), {}), true, 'plain scope=fleet on a hub');
  assert.equal(fleet.isFleetRequest(req({ 'x-ctm-forwarded-by': 'hub-1' }), url('?scope=fleet'), {}), false,
    'a forwarded leg never fans out again');
  assert.equal(fleet.isFleetRequest(req({ 'x-ctm-machine': 'box-a' }), url('?scope=fleet'), {}), false,
    'a leg addressed to a named machine never fans out');
  assert.equal(fleet.isFleetRequest(req(), url('?scope=fleet&machine=box-a'), {}), false,
    '?machine= wins — the single-box proxy is not a fan-out');
  assert.equal(fleet.isFleetRequest(req(), url('?scope=fleet'), { CTM_SESSION_CONTEXT_POOL: '0' }), false,
    'the ONE kill switch is honoured');
  assert.equal(fleet.isFleetRequest(req(), url(''), {}), false, 'no scope at all');
  assert.equal(fleet.isFleetRequest(req(), url('?scope=local'), {}), false, 'scope=local');
  assert.equal(fleet.isFleetRequest(req(), url('?machine=box-a'), {}), false);
  assert.equal(fleet.isFleetRequest(req(), url('?scope=fleet'), { CTM_SESSION_CONTEXT_POOL: '1' }), true,
    'an explicit ON pool is still a fleet request');
  if (typeof Headers === 'function') {
    assert.equal(fleet.isFleetRequest({ headers: new Headers({ 'x-ctm-machine': 'box-a' }) }, url('?scope=fleet'), {}),
      false, 'a fetch-like Headers object is read the same way');
  }
});

test('the forwarded leg drops scope/token/machine/owner and sets owner=self', () => {
  const search = fleet.forwardSearchFor(new URL(
    'http://hub.example/api/recent-sessions?scope=fleet&token=secret&machine=box-a&owner=other&limit=200&q=parser&rescan=1',
  ));
  assert.equal(search.startsWith('?'), true);
  const params = new URLSearchParams(search);
  assert.equal(params.get('scope'), null, 'a forwarded leg carries no scope');
  assert.equal(params.get('token'), null, 'a route credential is never forwarded');
  assert.equal(params.get('machine'), null);
  assert.equal(params.get('owner'), 'self', 'the box filters to its own rows');
  assert.equal(params.get('limit'), '200', 'the rest of the caller\'s read rides along');
  assert.equal(params.get('q'), 'parser');
  assert.equal(params.get('rescan'), '1');
  // An already-self owner is idempotent, and an empty query is still a well-formed '?'.
  assert.equal(new URLSearchParams(fleet.forwardSearchFor(new URL('http://hub.example/api/recent-sessions?owner=self'))).get('owner'), 'self');
  assert.equal(fleet.forwardSearchFor(new URL('http://hub.example/api/recent-sessions')), '?owner=self');
});

// ---------------------------------------------------------------------------------------------
// Dedup and provenance
// ---------------------------------------------------------------------------------------------

test('dedupeFleetRows — local wins, a copy of our session is dropped, a lineage-owned row stays, every box row is stamped, nothing is mutated', () => {
  const localRows = [
    { id: 's-local', activityMs: 5 },
    { id: 's-both', activityMs: 4, title: 'local copy' },
  ];
  const lists = [
    {
      machine_id: 'box-a',
      machine_name: 'Box A',
      rows: [
        { id: 's-both', ownerInstanceId: 'box-a', title: 'box-a copy' },
        { id: 's-a1', ownerInstanceId: 'box-a', title: 'A own' },
        { id: 's-a1-unowned', ownerInstanceId: '', title: 'A unowned' },
        { id: 's-foreign', ownerInstanceId: 'hub-1', title: 'the hub\'s own session echoed' },
        { id: 's-a-old', ownerInstanceId: 'box-a-old-lineage', title: 'A own, under its older lineage id' },
      ],
    },
    {
      machine_id: 'box-b',
      machine_name: 'Box B',
      rows: [
        { id: 's-a1', ownerInstanceId: 'box-b', title: 'B claims A' },
        { id: 's-b1', ownerInstanceId: 'box-b', title: 'B own' },
      ],
    },
  ];

  const out = fleet.dedupeFleetRows(localRows, lists, (row) => String(row.id || ''), new Set(['hub-1', 'hub-1-old']));

  // Local rows come first, first-class and unchanged (same objects, no stamp).
  assert.equal(out[0], localRows[0]);
  assert.equal(out[1], localRows[1]);
  assert.equal('machine' in localRows[0], false);
  // A local id beats a box row with the same id.
  assert.equal(out.filter((row) => row.id === 's-both').length, 1);
  assert.equal(out[1].title, 'local copy');
  // A box row owned by this hub (its id or lineage) is a COPY of our session and is dropped.
  assert.equal(out.some((row) => row.id === 's-foreign'), false);
  // A box row owned by an id that is neither ours nor the box's registry id is the box's own older
  // lineage (the box filtered owner=self by its lineage) — it is kept.
  assert.equal(out.find((row) => row.id === 's-a-old').machine, 'box-a');
  // Among box rows sharing an id, the owner row wins; ties keep the first seen.
  assert.equal(out.find((row) => row.id === 's-a1').title, 'A own');
  assert.equal(out.filter((row) => row.id === 's-a1').length, 1);
  // Every surviving box row is a NEW object, stamped with its provenance.
  for (const id of ['s-a1', 's-b1', 's-a1-unowned']) {
    const row = out.find((entry) => entry.id === id);
    assert.ok(row, `${id} survived`);
    assert.equal(row.machine, id === 's-b1' ? 'box-b' : 'box-a');
    assert.equal(row.machineName, id === 's-b1' ? 'Box B' : 'Box A');
  }
  // No input row was mutated by the stamping.
  assert.equal('machine' in lists[0].rows[0], false);
  assert.equal('machineName' in lists[0].rows[1], false);
});

test('among box rows with the same id the owner\'s wins whichever order they arrived in', () => {
  const unowned = { machine_id: 'box-c', machine_name: 'Box C', rows: [{ id: 's-x', ownerInstanceId: '', title: 'unowned copy' }] };
  const owned = { machine_id: 'box-d', machine_name: 'Box D', rows: [{ id: 's-x', ownerInstanceId: 'box-d', title: 'owner copy' }] };
  const rowId = (row) => String(row.id || '');

  assert.equal(fleet.dedupeFleetRows([], [unowned, owned], rowId).find((r) => r.id === 's-x').title, 'owner copy');
  assert.equal(fleet.dedupeFleetRows([], [owned, unowned], rowId).find((r) => r.id === 's-x').title, 'owner copy');
  // An id-less row is kept and never merged, and is still stamped.
  const anonymous = { machine_id: 'box-c', machine_name: 'Box C', rows: [{ title: 'no id' }, { title: 'no id either' }] };
  const out = fleet.dedupeFleetRows([], [anonymous], rowId);
  assert.equal(out.length, 2);
  assert.equal(out[0].machine, 'box-c');
});

// ---------------------------------------------------------------------------------------------
// Stale-if-error
// ---------------------------------------------------------------------------------------------

function indexMedDeps(overrides = {}) {
  return {
    machineRows: () => [machine('box-a')],
    localIdentity: () => ({ ...SELF }),
    // The hub's own lineage (an old id of this same hub); SELF.instanceId is always added.
    localOwnerIds: () => new Set(['ctm-self-old']),
    // A FRESH stale cache per test: the production default is module-level shared state.
    lastGood: fleet.createFleetLastGood(),
    ...fakeTimers(),
    deadlineMs: 2_000,
    ...overrides,
  };
}

test('an ok answer is cached and served stale (with as_of) after the member goes unreachable', async () => {
  const lastGood = fleet.createFleetLastGood({ now: () => 1_000 });
  let answer = () => okList([{ id: 'a1', ownerInstanceId: 'box-a', activityMs: 9, title: 'A own' }]);
  const forward = (request) => Promise.resolve(answer(request.machine, request));
  const deps = indexMedDeps({ forward, lastGood });
  const spec = recentSpec();
  const local = localJson({ sessions: [{ id: 'local-1', activityMs: 10 }], total: 1 });

  const first = fakeRes();
  await fleet.fleetRouted('GET /api/recent-sessions', local, spec, deps)({ headers: {} }, first, fleetUrl());
  const firstBody = first.json();
  assert.deepEqual(firstBody.machines, [
    { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 1 },
    { machine_id: 'box-a', machine_name: 'box-box-a', status: 'ok', count: 1 },
  ]);
  assert.equal(firstBody.partial, false);
  assert.equal(firstBody.total, 2, 'a search-style total follows the merged length');

  // The member dies. The hub must still show its sessions, labelled stale — never an empty silence.
  answer = () => ({ ok: false, code: 'machine_unreachable', error: 'timeout' });
  const second = fakeRes();
  await fleet.fleetRouted('GET /api/recent-sessions', local, spec, deps)({ headers: {} }, second, fleetUrl());
  const secondBody = second.json();
  assert.deepEqual(secondBody.machines, [
    { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 1 },
    { machine_id: 'box-a', machine_name: 'box-box-a', status: 'stale', count: 1, as_of: 1_000 },
  ]);
  assert.equal(secondBody.partial, true);
  const stale = secondBody.sessions.find((row) => row.id === 'a1');
  assert.ok(stale, "the member's last good rows are still served");
  assert.equal(stale.stale, true, 'RFC 5861: the stale copy is visible');
  assert.equal(stale.machine, 'box-a');
  assert.equal(stale.machineName, 'box-box-a');
});

test('a search-shaped spec never caches, and prune drops a machine that left machineRows()', async () => {
  const lastGood = fleet.createFleetLastGood({ now: () => 7_000 });
  const forward = recorder(() => okList([{ id: 'a1', ownerInstanceId: 'box-a' }]));
  const deps = indexMedDeps({ forward, lastGood });
  const local = localJson({ sessions: [], total: 0 });
  const key = (machineId, limit = 50) => `GET /api/recent-sessions\u0000${machineId}\u0000${limit}`;

  // lastGood:false — an eligible request shape that simply is not cached (search routes).
  const searchLike = recentSpec({ lastGood: false, limitOf: () => 10 });
  await fleet.fleetRouted('GET /api/sessions/search', local, searchLike, deps)({ headers: {} }, fakeRes(), fleetUrl());
  assert.equal(lastGood.get('GET /api/sessions/search\u0000box-a\u000010'), null, 'a non-cacheable route stores nothing');

  // A cacheable route stores under the key; a filtered request stores nothing either.
  const spec = recentSpec();
  await fleet.fleetRouted('GET /api/recent-sessions', local, spec, deps)({ headers: {} }, fakeRes(), fleetUrl());
  assert.deepEqual(lastGood.get(key('box-a')), { rows: [{ id: 'a1', ownerInstanceId: 'box-a' }], at: 7_000 });

  lastGood.set('GET /api/recent-sessions\u0000box-gone\u000050', [{ id: 'g1' }]);
  lastGood.prune(new Set(['box-a']));
  assert.equal(lastGood.get('GET /api/recent-sessions\u0000box-gone\u000050'), null, 'a removed machine\'s entry is dropped');

  // ...and the wrapper prunes on every fleet call, with the ids machineRows() currently holds.
  lastGood.set('GET /api/recent-sessions\u0000box-gone\u000050', [{ id: 'g1' }]);
  await fleet.fleetRouted('GET /api/recent-sessions', local, spec, deps)({ headers: {} }, fakeRes(), fleetUrl());
  assert.equal(lastGood.get('GET /api/recent-sessions\u0000box-gone\u000050'), null);
});

// ---------------------------------------------------------------------------------------------
// fleetRouted end-to-end — the envelope, the verbatim pass-throughs, the non-fleet passthrough
// ---------------------------------------------------------------------------------------------

test('fleetRouted: the fleet envelope is the local body with merged rows, machines (self first) and partial', async () => {
  const forward = recorder((box) => (box.instanceId === 'box-a'
    ? okList([{ id: 'a1', ownerInstanceId: 'box-a', activityMs: 9 }])
    : { ok: false, code: 'machine_unreachable', error: 'timeout' }));
  const res = fakeRes();
  const local = localJson({ sessions: [{ id: 'local-1', activityMs: 10 }], total: 1 });
  await fleet.fleetRouted('GET /api/recent-sessions', local, recentSpec(), indexMedDeps({
    forward,
    machineRows: () => [machine('box-a'), machine('box-b'), machine('box-off', { enabled: false })],
  }))({ headers: {} }, res, fleetUrl());

  assert.equal(res.state.status, 200, 'the local leg\'s status, 2xx even when partial');
  assert.equal(res.state.headers['Content-Type'], 'application/json');
  const body = res.json();
  assert.deepEqual(body.sessions.map((row) => row.id), ['local-1', 'a1'], 'one comparator over the merged rows');
  assert.deepEqual(body.machines, [
    { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok', count: 1 },
    { machine_id: 'box-a', machine_name: 'box-box-a', status: 'ok', count: 1 },
    { machine_id: 'box-b', machine_name: 'box-box-b', status: 'timeout', count: 0 },
    { machine_id: 'box-off', machine_name: 'box-box-off', status: 'skipped', count: 0, reason: 'disabled', detail: 'disabled' },
  ]);
  assert.equal(body.partial, true, 'partial iff any member is not ok');
  assert.equal(body.total, 2, 'the search-style total is rewritten to the merged length');
  assert.equal(forward.requests.length, 2, 'an undialable member is never dialled');
});

test('a fleet skipped member names WHY — a rotated peer names the id that answered', async () => {
  const T = Date.UTC(2026, 0, 5, 12, 0, 0);
  const res = fakeRes();
  const local = localJson({ sessions: [{ id: 'local-1', activityMs: 10 }], total: 1 });
  await fleet.fleetRouted('GET /api/recent-sessions', local, recentSpec(), indexMedDeps({
    forward: recorder(() => okList([])),
    machineRows: () => [
      machine('box-a'),
      { instanceId: 'box-rotated', displayName: 'rotated', url: 'http://box-rotated.example:3456', enabled: true, health: 'unreachable', healthDetail: 'identity_changed', lastSeenAt: T, peer: { observedInstanceId: 'box-new', observedAt: T } },
    ],
  }))({ headers: {} }, res, fleetUrl());

  const machines = res.json().machines;
  const rotated = machines.find((m) => m.machine_id === 'box-rotated');
  assert.equal(rotated.status, 'skipped');
  assert.equal(rotated.reason, 'identity_changed');
  assert.equal(rotated.detail, 'identity_changed: box-new');
  assert.equal(rotated.observed_instance_id, 'box-new');
  // No skipped entry in the envelope is ever bare.
  for (const entry of machines.filter((m) => m.status === 'skipped')) {
    assert.ok(String(entry.reason || '').length > 0, `${entry.machine_id} is skipped with no reason`);
  }
});

test('fleetRouted: a box\'s copies of this hub\'s sessions (owned by our id or lineage) never reach the answer', async () => {
  const forward = recorder(() => okList([
    { id: 'box-own', ownerInstanceId: 'box-a', activityMs: 9 },
    { id: 'copy-current', ownerInstanceId: 'ctm-self', activityMs: 8 },
    { id: 'copy-old-lineage', ownerInstanceId: 'ctm-self-old', activityMs: 7 },
  ]));
  const res = fakeRes();
  await fleet.fleetRouted('GET /api/recent-sessions', localJson({ sessions: [] }), recentSpec(), indexMedDeps({ forward }))(
    { headers: {} }, res, fleetUrl(),
  );
  assert.deepEqual(res.json().sessions.map((row) => row.id), ['box-own'], 'copies dropped even when the hub no longer lists them');
});

test('fleetRouted: a local leg that cannot be merged is re-emitted verbatim (202 with no rows array, and a non-JSON body)', async () => {
  const forward = recorder(() => okList([{ id: 'a1' }]));

  // 202 + a body with no `sessions` array: nothing to merge into.
  const pendingRes = fakeRes();
  await fleet.fleetRouted('GET /api/recent-sessions', localJson({ pending: true }, 202), recentSpec(), indexMedDeps({ forward }))(
    { headers: {} }, pendingRes, fleetUrl(),
  );
  assert.equal(pendingRes.state.status, 202);
  assert.deepEqual(pendingRes.json(), { pending: true }, 'no machines/partial keys were added');

  // A non-JSON local body: json === null, so the captured bytes are written with no merge.
  const htmlRes = fakeRes();
  await fleet.fleetRouted('GET /api/recent-sessions', localJson('<html>not json</html>', 200, 'text/plain'), recentSpec(), indexMedDeps({ forward }))(
    { headers: {} }, htmlRes, fleetUrl(),
  );
  assert.equal(htmlRes.state.status, 200);
  assert.equal(htmlRes.state.headers['Content-Type'], 'text/plain');
  assert.equal(htmlRes.body(), '<html>not json</html>', 'byte-for-byte verbatim');

  // A non-2xx local leg is likewise passed through untouched.
  const boomRes = fakeRes();
  await fleet.fleetRouted('GET /api/recent-sessions', localJson({ error: 'boom' }, 500), recentSpec(), indexMedDeps({ forward }))(
    { headers: {} }, boomRes, fleetUrl(),
  );
  assert.equal(boomRes.state.status, 500);
  assert.deepEqual(boomRes.json(), { error: 'boom' });
});

test('fleetRouted: a local leg that throws before answering is a 500, never a rejected request', async () => {
  const forward = recorder(() => okList([{ id: 'a1' }]));
  const res = fakeRes();
  const warn = console.warn;
  const warned = [];
  console.warn = (line) => { warned.push(String(line)); };
  try {
    const outcome = await fleet.fleetRouted('GET /api/recent-sessions', () => { throw new Error('local boom'); }, recentSpec(), indexMedDeps({ forward }))(
      { headers: {} }, res, fleetUrl(),
    );
    assert.equal(outcome, undefined, 'the wrapper resolves; it does not reject into the router');
  } finally {
    console.warn = warn;
  }
  assert.equal(res.state.status, 500);
  assert.deepEqual(res.json(), { error: 'fleet_local_failed' });
  assert.ok(warned.some((line) => line.includes('local boom')), 'the failure is reported');
});

test('fleetRouted: a non-fleet request returns the local handler\'s own result, untouched', () => {
  const sentinel = { local: 'answer' };
  const seen = [];
  const wrapped = fleet.fleetRouted('GET /api/recent-sessions', (req, res, url) => { seen.push(url.pathname); return sentinel; }, recentSpec());

  assert.equal(wrapped({ headers: {} }, fakeRes(), new URL('http://hub.example/api/recent-sessions')), sentinel);
  assert.equal(wrapped({ headers: {} }, fakeRes(), new URL('http://hub.example/api/recent-sessions?scope=fleet&machine=box-a')), sentinel,
    '?machine= keeps the single-box passthrough');
  assert.equal(wrapped({ headers: { 'x-ctm-forwarded-by': 'hub-1' } }, fakeRes(), fleetUrl()), sentinel);
  assert.deepEqual(seen, ['/api/recent-sessions', '/api/recent-sessions', '/api/recent-sessions']);
  assert.equal(wrapped[fleet.FLEET_ROUTED], 'GET /api/recent-sessions', 'the handler is tagged with its route');
});

test('captureLocal: a minimal ServerResponse stand-in resolves on end() with status/headers/raw/json', async () => {
  const captured = await fleet.captureLocal((req, res) => {
    res.setHeader('X-From', 'local');
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.write('{"sess');
    res.end('ions":[]}');
  }, {}, new URL('http://hub.example/api/recent-sessions'));

  assert.equal(captured.status, 201);
  assert.equal(captured.headers['X-From'], 'local', 'the local leg\'s own header casing survives');
  assert.equal(captured.headers['Content-Type'], 'application/json');
  assert.equal(captured.raw.toString('utf8'), '{"sessions":[]}');
  assert.deepEqual(captured.json, { sessions: [] });
});

test('captureLocal: a local leg that throws before end() rejects the capture, never hangs', async () => {
  await assert.rejects(
    () => fleet.captureLocal(() => { throw new Error('local exploded'); }, {}, new URL('http://hub.example/x')),
    /local exploded/,
  );
  await assert.rejects(
    () => fleet.captureLocal(() => Promise.reject(new Error('local rejected')), {}, new URL('http://hub.example/x')),
    /local rejected/,
  );
});

// ---------------------------------------------------------------------------------------------
// Meta: abuse — a hostile fan-out still settles exactly once, and leaks nothing
// ---------------------------------------------------------------------------------------------

test('meta (abuse): 20 members — 19 never answer and 1 throws synchronously — one settle, 19 timeout + 1 error, no leaked timer', async () => {
  const hanging = [];
  const calls = [];
  const forward = (request) => {
    calls.push(request);
    if (request.machine.instanceId === 'box-boom') throw new Error('synchronous forward failure');
    const wait = deferred();
    hanging.push(wait);
    return wait.promise;
  };
  const members = [...Array.from({ length: 19 }, (_, i) => machine(`box-${i}`)), machine('box-boom')];
  const timers = fakeTimers();
  const pending = fleet.fanOutMembers(members, {
    pathname: '/api/recent-sessions',
    search: '?limit=50&owner=self',
    parse: listParser(),
  }, { forward, ...timers, deadlineMs: 2_000 });

  await flushAll();
  assert.equal(calls.length, 20, 'exactly one leg per member — the sync throw did not abort the loop');
  assert.equal(timers.queueSize(), 1, 'still exactly one deadline');

  assert.equal(timers.fire(), true);
  const result = await pending;
  const statuses = [...result.statuses.values()];
  assert.equal(statuses.filter((status) => status === 'timeout').length, 19);
  assert.equal(statuses.filter((status) => status === 'error').length, 1);
  assert.equal(result.statuses.get('box-boom'), 'error', 'a thrown forward is a per-member status, never thrown');
  assert.equal(result.lists.length, 0);
  assert.equal(timers.queueSize(), 0, 'no timer leaked past the settle');

  // One of the stragglers answers 1 ms after the settle: still nothing changes.
  hanging[0].resolve(okList([{ id: 'late-1' }]));
  await flushAll();
  assert.equal(result.lists.length, 0);
  assert.equal([...result.statuses.values()].filter((status) => status === 'ok').length, 0);
  assert.equal(timers.queueSize(), 0);
});

test('meta (no recursion): every leg the wrapper builds carries no scope, and requests == dialable members', async () => {
  const forward = recorder(() => okList([{ id: 'a1', ownerInstanceId: 'box-a' }]));
  const res = fakeRes();
  await fleet.fleetRouted('GET /api/recent-sessions', localJson({ sessions: [] }), recentSpec(), indexMedDeps({
    forward,
    // A fixture error on purpose: the machine list names THIS machine and an undialable box.
    machineRows: () => [machine('ctm-self'), machine('box-a'), machine('box-off', { enabled: false })],
  }))({ headers: {} }, res, fleetUrl());

  assert.equal(forward.requests.length, 1, 'one leg per dialable member — self is never dialled back');
  for (const request of forward.requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.pathname, '/api/recent-sessions');
    assert.equal(new URLSearchParams(request.search).get('scope'), null, 'a forwarded leg never says scope');
    assert.equal(new URLSearchParams(request.search).get('owner'), 'self');
  }
  assert.deepEqual(res.json().machines.map((entry) => [entry.machine_id, entry.status]), [
    ['ctm-self', 'ok'],
    ['box-a', 'ok'],
    ['box-off', 'skipped'],
  ]);
});

// ---------------------------------------------------------------------------------------------
// parseListLeg — the per-member verdict
// ---------------------------------------------------------------------------------------------

test('parseListLeg: names a transport failure by type, and rejects anything unmergeable', () => {
  const spec = { rowsKey: 'sessions' };
  assert.deepEqual(fleet.parseListLeg({ ok: false, code: 'machine_unreachable', error: 'timeout' }, spec),
    { error: true, status: 'timeout' });
  assert.deepEqual(fleet.parseListLeg({ ok: false, code: 'machine_unreachable', error: 'refused' }, spec),
    { error: true, status: 'unreachable' });
  assert.deepEqual(fleet.parseListLeg({ ok: false, code: 'machine_rejected' }, spec), { error: true, status: 'error' });
  assert.deepEqual(fleet.parseListLeg({ ok: true, status: 503, text: '{}' }, spec), { error: true, status: 'error' });
  assert.deepEqual(fleet.parseListLeg({ ok: true, status: 200, text: '<html>' }, spec), { error: true, status: 'error' });
  assert.deepEqual(fleet.parseListLeg({ ok: true, status: 200, text: '{"sessions":{}}' }, spec), { error: true, status: 'error' });

  const good = fleet.parseListLeg({ ok: true, status: 200, text: '{"sessions":[{"id":"a"}],"partialish":1}' }, spec);
  assert.equal(good.error, false);
  assert.deepEqual(good.rows, [{ id: 'a' }]);
  assert.equal(good.body.partialish, 1);

  // rowsKey null: the local body IS the array (the conversations route's bare-array shape).
  assert.equal(fleet.parseListLeg({ ok: true, status: 200, text: '[{"id":"a"}]' }, { rowsKey: null }).rows.length, 1);
  assert.equal(fleet.parseListLeg({ ok: true, status: 200, text: '{"a":1}' }, { rowsKey: null }).error, true);
});

test('fleetRouted refuses a missing or partial spec where the route is built (a misspelled export once shipped `{"undefined": [...]}`)', () => {
  const local = () => undefined;
  assert.throws(() => fleet.fleetRouted('GET /api/x', local, undefined), /incomplete spec \(spec\)/);
  assert.throws(() => fleet.fleetRouted('GET /api/x', local, { rowsKey: 'sessions', rowId: () => '', select: (r) => r }), /limitOf/);
  assert.throws(() => fleet.fleetRouted('GET /api/x', local, { rowId: () => '', select: (r) => r, limitOf: () => 1 }), /rowsKey\|fleetRowsKey/);
  assert.throws(() => fleet.fleetRouted('GET /api/x', local, { rowsKey: 'sessions', rowId: () => '', select: (r) => r, limitOf: () => 1, lastGood: true }), /unfiltered/,
    'a cacheable spec must say which requests are unfiltered');
  // A search-shaped spec (never cached) needs no `unfiltered`.
  assert.doesNotThrow(() => fleet.fleetRouted('GET /api/x', local, { rowsKey: 'results', rowId: () => '', select: (r) => r, limitOf: () => 1, lastGood: false }));
});

test.describe('cleanup computer sources', () => {
  const Fleet = require('../public/js/session-cleanup-fleet');
  const row = (id, atMs) => ({ id, label: id, atMs, cwd: '/tmp/'+id });
  const envelope = (candidates, extra = {}) => ({ query: 'merge', mode: 'all', days: null, candidates, total: candidates.length, protectedCount: 0, truncated: false, ...extra });
  const normalize = value => value;
  test('finds the merge on its owner when this computer has no matches and qualifies duplicate IDs', async () => {
    for (const invalid of [null, {}, []]) assert.throws(() => Fleet.sources(invalid));
    const sources = Fleet.sources({ machines: [{instanceId:'box-a',displayName:'Box A',enabled:true},{instanceId:'box-a',displayName:'duplicate'},{instanceId:'off',enabled:false}] });
    assert.deepEqual(sources.map(s=>s.id), ['', 'box-a']);
    const requests=[];
    const result=await Fleet.preview({sources,scope:'*',body:{mode:'all',query:'merge'},normalize,request:async(path,body)=>{requests.push({path,body});return {ok:true,data:envelope(path.includes('machine=box-a')?[{...row('merge',10),owner:'wrong',presentation:{agentType:'codex',machine:{id:'wrong',name:'Wrong'},workspace:null}}]:[])};}});
    assert.equal(result.candidates[0].owner,'box-a');
    assert.equal(result.candidates[0].ownerName,'Box A');
    assert.equal(result.candidates[0].presentation.agentType, 'codex');
    assert.deepEqual(result.candidates[0].presentation.machine, {id:'box-a',name:'Box A'});
    assert.equal(result.candidates[0].selectionKey,JSON.stringify(['box-a','merge']));
    assert.equal(result.scopeKey,'*');
    assert.equal(requests.length,2);
    const dup=await Fleet.preview({sources,scope:'*',body:{mode:'all',query:'merge'},normalize,request:async()=>({ok:true,data:envelope([row('same',10)])})});
    assert.equal(new Set(dup.candidates.map(Fleet.key)).size,2);
    const remoteKey = Fleet.key({ owner: 'box-a', id: 'merge' });
    assert.notEqual(Fleet.key({ owner: '', id: remoteKey }), remoteKey);
  });
  const keptRow = (id, atMs, reason) => ({ id, label: id, cwd: '/tmp/'+id, atMs, reason });
  test('decorates and merges kept rows like candidates and tolerates a box that sends none', async () => {
    const sources=[{id:'',name:'Local'},{id:'box-a',name:'Box A'},{id:'old',name:'Old build'}];
    const request=async path=>{
      if (path.includes('machine=old')) {
        // An older build has no `kept` key at all: an empty list, never a failed leg.
        return {ok:true,data:{mode:'all',days:null,candidates:[row('old-candidate',1)],total:1,protectedCount:0,truncated:false}};
      }
      if (path.includes('machine=box-a')) {
        return {ok:true,data:{...envelope([row('remote-candidate',2)]),kept:[keptRow('remote-kept',20,'protected')]}};
      }
      return {ok:true,data:{...envelope([row('local-candidate',3)]),kept:[keptRow('local-recent',10,'recent'),keptRow('local-unreadable',null,'unreadable')]}};
    };
    const data=await Fleet.preview({sources,scope:'*',body:{mode:'all'},normalize,request});
    assert.deepEqual(data.warnings,[]);
    // newest first (atMs 20 > 10), the unreadable recency last
    assert.deepEqual(data.kept.map(r=>[r.owner,r.id,r.reason]),[['box-a','remote-kept','protected'],['','local-recent','recent'],['','local-unreadable','unreadable']]);
    assert.equal(data.kept[0].ownerName,'Box A');
    assert.deepEqual(data.kept[0].presentation,{agentType:'unknown',machine:{id:'box-a',name:'Box A'},workspace:null});
    assert.equal(data.kept[0].selectionKey,JSON.stringify(['box-a','remote-kept']));
    assert.equal(data.kept[1].selectionKey,JSON.stringify(['','local-recent']));
    assert.equal(data.keptTruncated,false);
    // kept rows are never mixed into the closable list, and the leg without `kept` adds none
    assert.deepEqual(data.candidates.map(r=>r.id),['old-candidate','remote-candidate','local-candidate']);
    assert.equal(data.kept.some(r=>r.id==='old-candidate'),false);
  });
  test('caps the merged kept rows at 200 newest-first and reports keptTruncated', async () => {
    const sources=[{id:'',name:'Local'}];
    const kepts=Array.from({length:250},(_,i)=>keptRow('k'+String(i).padStart(3,'0'),i+1,'recent'));
    const data=await Fleet.preview({sources,scope:'*',body:{mode:'all'},normalize,request:async()=>({ok:true,data:{...envelope([]),kept:kepts}})});
    assert.equal(data.kept.length,200);
    assert.equal(data.keptTruncated,true);
    assert.equal(data.kept[0].id,'k249');
    assert.equal(data.kept[199].id,'k050');
    const short=await Fleet.preview({sources,scope:'*',body:{mode:'all'},normalize,request:async()=>({ok:true,data:{...envelope([]),kept:[keptRow('only',1,'protected')],keptTruncated:true}})});
    assert.equal(short.keptTruncated,true);
    assert.equal(short.kept.length,1);
  });
  test('keeps scoped failures visible and caps the merged oldest results at 200', async () => {
    const sources=[{id:'',name:'Local'},{id:'box-a',name:'Box A'},{id:'down',name:'Offline'}];
    const data=await Fleet.preview({sources,scope:'*',body:{mode:'all',query:'merge'},normalize,request:async path=>path.includes('down')?{ok:false,status:502}:{ok:true,data:envelope(Array.from({length:150},(_,i)=>row('r'+i,path.includes('box-a')?i+1:i+1000)))}});
    assert.equal(data.candidates.length,200);assert.equal(data.total,300);assert.equal(data.truncated,true);assert.equal(data.candidates[0].atMs,1);assert.equal(data.candidates[0].owner,'box-a');assert.match(data.warnings.join(' '),/Offline/);
    const tied = await Fleet.preview({sources:[sources[0]],scope:'*',body:{mode:'all'},normalize,
      request:async()=>({ok:true,data:envelope([row('A',10),row('"',10)])})});
    assert.deepEqual(tied.candidates.map(item=>item.id), ['"','A']);
    await assert.rejects(Fleet.preview({sources,scope:'missing',body:{},normalize,request:async()=>({ok:true,data:envelope([])})}));
    await assert.rejects(Fleet.preview({sources,scope:'',body:{days:14},normalize,request:async()=>({ok:false,status:403})}), error => error.permission === true);
  });
  test('closes exact selected rows per owner and rejects foreign or incomplete receipts without retry', async () => {
    const rows=[{...row('same',10),owner:'',ownerName:'Local'},{...row('same',11),owner:'box-a',ownerName:'Box A'}];
    const calls=[];
    const result=await Fleet.close({rows,body:{mode:'all'},request:async(path,body)=>{calls.push({path,body});return {ok:true,data:path.includes('machine')?{closed:['foreign'],skipped:[],failed:[]}:{closed:['same'],skipped:[],failed:[]}};}});
    assert.deepEqual(result.closed,[JSON.stringify(['','same'])]);assert.deepEqual(result.failed,[{id:JSON.stringify(['box-a','same']),reason:'close_unconfirmed'}]);assert.equal(calls.length,2);
    assert.deepEqual(calls[1].body,{mode:'all',selections:[{id:'same',atMs:11}]});
    for(const data of [{closed:[],skipped:[],failed:[]},{closed:['same','same'],skipped:[],failed:[]},{closed:['same']},null]) {
      const r=await Fleet.close({rows:[rows[0]],body:{days:14},request:async()=>({ok:true,data})});assert.equal(r.closed.length,0);assert.equal(r.failed.length,1);
    }
    let invalidCalls = 0;
    for (const unsafe of [{id:'unsafe',atMs:10}, {id:'unsafe',owner:'box-a',atMs:NaN}]) {
      await assert.rejects(Fleet.close({rows:[unsafe],body:{days:14},request:async()=>{invalidCalls++;}}), {code:'bad_rows'});
    }
    assert.equal(invalidCalls,0);
  });
  test('bounds in-flight owner work without a real-clock assertion', async () => {
    const sources=Array.from({length:9},(_,i)=>({id:'owner'+i,name:'Owner '+i}));
    let pending=0,peak=0;const releases=[];let notify;let barrier=new Promise(resolve=>{notify=resolve;});
    const request=()=>new Promise(resolve=>{pending++;peak=Math.max(peak,pending);releases.push(()=>{pending--;resolve({ok:true,data:envelope([])});});if(pending===4)notify();});
    const options={sources,scope:'*',body:{mode:'all',query:'merge'},normalize,request};
    const work=Promise.all([Fleet.preview(options),Fleet.preview(options)]);
    await barrier;assert.equal(pending,4);
    while(releases.length){const batch=releases.splice(0);batch.forEach(release=>release());await new Promise(resolve=>setImmediate(resolve));}
    await work;assert.equal(peak,4);
  });
});


test('cleanup metadata membership agrees with the Recent Sessions search path', async () => {
  const Search = require('../public/js/session-search-utils');
  const { createSessionCleanup } = require('../lib/session-cleanup');
  const now = 1800000000000;
  const day = 86400000;
  // Paired runtime and Recent records deliberately use their real field names.
  // The reference path is the sidebar's actual rankLocalSessionHits entry point.
  const pairs = [
    { id: 'array', runtime: {agentSessionIds:['bbbbbbbb-1111-4111-8111-111111111111']},
      recent: {agentSessionIds:['bbbbbbbb-1111-4111-8111-111111111111']} },
    { id: 'csv', runtime: {agent_session_ids:'cccccccc-1111-4111-8111-111111111111'},
      recent: {agent_session_ids:'cccccccc-1111-4111-8111-111111111111'} },
    { id: 'linked', runtime: {agentSessions:[{agent_session_id:'dddddddd-1111-4111-8111-111111111111'}]},
      recent: {agentSessions:[{agent_session_id:'dddddddd-1111-4111-8111-111111111111'}]} },
    { id: 'runtime-provider', runtime: {_claudeSessionId:'eeeeeeee-1111-4111-8111-111111111111'},
      recent: {agentSessionId:'eeeeeeee-1111-4111-8111-111111111111'} },
    { id: 'cached-link', runtime: {_agentSessionsPayloadCache:{at:now,value:[{agentSessionId:'ffffffff-1111-4111-8111-111111111111'}]}},
      recent: {agentSessions:[{agentSessionId:'ffffffff-1111-4111-8111-111111111111'}]} },
    { id: 'prompt', runtime: {firstMessage:'/publish cached greeting'},
      recent: {firstMessage:'/publish cached greeting'} },
    { id: 'title', runtime: {aiTitle:'Fleet MERGE summary'},
      recent: {aiTitle:'Fleet MERGE summary'} },
    { id: 'branch', runtime: {branch:'feat/metadata-parity'},
      recent: {gitBranch:'feat/metadata-parity'} },
    { id: 'project', runtime: {cwd:'/srv/parity-workspace'},
      recent: {project:'/srv/parity-workspace'} },
    { id: 'label', runtime: {label:'Visible renamed label'},
      recent: {label:'Visible renamed label'} },
    { id: 'aaaaaaaa-1111-4111-8111-111111111111', runtime: {}, recent: {} },
  ];
  const rows = pairs.map(pair => ({id:pair.id,label:pair.id,cwd:'/tmp/'+pair.id,
    createdAt:now-40*day,...pair.runtime}));
  const recent = pairs.map(pair => ({sessionId:pair.id,label:pair.id,...pair.recent}));
  const service = createSessionCleanup({
    listSessions: () => rows,
    getSession: id => rows.find(row => row.id === id),
    viewFor: () => ({liveStatus:'idle',queueDepth:0}),
    verdictFor: () => ({status:'idle',lastAgentOutputAt:now-20*day}),
    closeSession: async () => { throw new Error('preview must never close'); },
    now: () => now,
    recoveryAdmission: () => null,
  });
  const queries = ['bbbbbbbb','cccccccc','dddddddd','eeeeeeee','ffffffff','“$publish”','  MERGE  ',
    'feat/metadata-parity','/srv/parity-workspace','visible   renamed',
    'http://example.test/#session=aaaaaaaa-1111-4111-8111-111111111111','no-such-metadata'];
  for (const query of queries) {
    const expected = Search.rankLocalSessionHits(recent,query,{
      activeLabel: row => row.label,nowMs:now,
    }).map(row => row.sessionId).sort();
    assert.equal(expected.length, query === 'no-such-metadata' ? 0 : 1, 'reference query: '+query);
    const actual = await service.preview({mode:'all',query});
    assert.deepEqual(actual.candidates.map(row => row.id).sort(),expected,'shared membership: '+query);
  }
});

// ---------------------------------------------------------------------------------------------
// The demand probe before the fan-out
// ---------------------------------------------------------------------------------------------
//
// The pool roster is owned by the coordinator role. On an ACCESS HUB — a hub that is not the
// coordinator — the ambient probe scope is empty by design, so nothing ever refreshes a member row:
// a box learned with `health: 'unknown'` is skipped by `isDialable` forever and a stale copied
// `reachable` is dialled at a dead `.localhost` forward. The fix acts at the only moment anyone
// cares: a fleet list request. Every test below injects a fake probe and an injected clock, so no
// assertion reads a wall clock and none touches the network.

/**
 * A registry row as the demand probe reads it: `enabled`, non-self, and its hub-clock
 * `lastAttemptAt` (0 = never probed).
 */
function registryRow(instanceId, { health = 'unknown', enabled = true, lastAttemptAt = 0 } = {}) {
  return { instanceId, displayName: `box-${instanceId}`, url: `http://${instanceId}.example:3456`, enabled, health, lastAttemptAt };
}

/** A FRESH coalescer per test (the production instance's gap stamp is process-wide state). */
function freshDemandDeps(overrides = {}) {
  const instance = demand.createDemandProbe();
  return { demandProbe: instance.demandProbe, ...overrides };
}

test('a fleet request demand-probes the stale out-of-scope row ONCE, and the fan-out runs on the REFRESHED rows', async () => {
  const calls = [];
  let row = registryRow('box-a'); // health 'unknown' + lastAttemptAt 0: undialable AND never probed
  const probe = (ids, timeoutMs) => {
    calls.push({ ids, timeoutMs });
    row = { ...row, health: 'reachable', lastAttemptAt: 5_000 }; // the probe's own write
    return Promise.resolve({ ok: true, probed: ids.length });
  };
  const forward = recorder(() => okList([{ id: 'a1', ownerInstanceId: 'box-a' }]));
  const res = fakeRes();
  const deps = indexMedDeps({
    forward,
    // ONE row list, read twice: the probe's candidate read and the fan-out's member read. The probe
    // REPLACES the row, so a list captured before it would still be 'unknown' and never dialled.
    machineRows: () => [row],
    ...freshDemandDeps({ probe, rows: () => [row], sessionScopeIds: () => [], now: () => 5_000 }),
  });

  await fleet.fleetRouted('GET /api/recent-sessions', localJson({ sessions: [] }), recentSpec(), deps)(
    { headers: {} }, res, fleetUrl(),
  );

  assert.deepEqual(calls, [{ ids: ['box-a'], timeoutMs: 2_000 }],
    'exactly ONE probe, of the stale out-of-scope row, at FLEET_DEMAND_PROBE_DIAL_MS');
  assert.equal(calls[0].timeoutMs, fleet.FLEET_DEMAND_PROBE_DIAL_MS, 'each dial gets the per-machine timeout');
  assert.ok(fleet.FLEET_DEMAND_PROBE_DIAL_MS < fleet.FLEET_DEMAND_PROBE_MS,
    'a dead box settles inside the budget, so the list reads the health the probe just wrote');
  assert.deepEqual(forward.requests.map((request) => request.machine.instanceId), ['box-a'],
    'the fan-out dialled the health the probe just wrote');
  assert.deepEqual(res.json().machines.map((entry) => [entry.machine_id, entry.status]), [
    ['ctm-self', 'ok'],
    ['box-a', 'ok'],
  ]);
});

test('two requests inside the 60 s gap probe once, and concurrent requests share the ONE in-flight probe', async () => {
  const calls = [];
  const pending = [];
  const probe = (ids, timeoutMs) => {
    calls.push({ ids, timeoutMs });
    return new Promise((resolve) => pending.push(resolve));
  };
  const settle = async () => {
    while (pending.length) pending.shift()({ ok: true });
    await flushAll();
  };
  const row = registryRow('box-a');
  const forward = recorder(() => okList([]));
  let clock = 1_000;
  const deps = indexMedDeps({
    forward,
    machineRows: () => [row],
    ...freshDemandDeps({ probe, rows: () => [row], sessionScopeIds: () => [], now: () => clock }),
  });
  const handler = fleet.fleetRouted('GET /api/recent-sessions', localJson({ sessions: [] }), recentSpec(), deps);

  // Two requests at once: ONE probe is in flight per process and both callers await it.
  const first = handler({ headers: {} }, fakeRes(), fleetUrl());
  const second = handler({ headers: {} }, fakeRes(), fleetUrl());
  await flushAll();
  assert.equal(calls.length, 1, 'concurrent callers share the one in-flight probe');
  await settle();
  await Promise.all([first, second]);
  assert.equal(pending.length, 0, 'both callers resolved through the shared probe');

  // ...and a third request inside the gap starts nothing at all.
  clock = 1_000 + (fleet.FLEET_DEMAND_PROBE_MIN_GAP_MS - 1);
  await handler({ headers: {} }, fakeRes(), fleetUrl());
  assert.equal(calls.length, 1, 'none started within FLEET_DEMAND_PROBE_MIN_GAP_MS of the last start');

  // One millisecond past the gap, the next fleet request probes again.
  clock = 1_000 + fleet.FLEET_DEMAND_PROBE_MIN_GAP_MS;
  const fourth = handler({ headers: {} }, fakeRes(), fleetUrl());
  await flushAll();
  assert.equal(calls.length, 2, 'the gap is closed after the window');
  await settle();
  await fourth;
  assert.equal(calls.length, 2, 'exactly one probe per window');
});

test('ambient-scope rows and freshly attempted rows are never demand-probed, and a non-fleet request never probes', async () => {
  const calls = [];
  const probe = (ids) => { calls.push(ids); return Promise.resolve({ ok: true }); };
  const now = 1_000_000;
  const rows = [
    registryRow('box-in-scope'), // stale, but the ambient sweep already refreshes it
    registryRow('box-fresh', { lastAttemptAt: now - 60_000 }), // 1 min old — inside the shared window
    registryRow('box-boundary', { lastAttemptAt: now - demand.MACHINE_STATS_STALE_MS }), // exactly 3 min: still fresh
    registryRow('box-off', { enabled: false }), // never dialled, never probed
    registryRow('ctm-self'), // this node's own row
    registryRow('box-stale', { lastAttemptAt: now - demand.MACHINE_STATS_STALE_MS - 1 }), // older than 3 min
  ];
  const forward = recorder(() => okList([]));
  const deps = indexMedDeps({
    forward,
    machineRows: () => rows,
    ...freshDemandDeps({
      probe,
      rows: () => rows,
      sessionScopeIds: () => ['box-in-scope'],
      now: () => now,
    }),
  });
  const handler = fleet.fleetRouted('GET /api/recent-sessions', localJson({ sessions: [] }), recentSpec(), deps);

  await handler({ headers: {} }, fakeRes(), fleetUrl());
  assert.deepEqual(calls, [['box-stale']],
    'only the enabled, non-self, out-of-scope row older than the shared 3 min window');

  // A non-fleet request is the local handler, untouched — zero probes (the probe rides isFleetRequest).
  const local = localJson({ sessions: [] });
  await fleet.fleetRouted('GET /api/recent-sessions', local, recentSpec(), deps)(
    { headers: {} }, fakeRes(), new URL('http://hub.example/api/recent-sessions?limit=50'),
  );
  assert.equal(calls.length, 1, 'a non-fleet request never probes');
});

test('a probe that throws, or that exceeds its budget, still lets the fan-out run on the stored rows', async () => {
  const row = { ...registryRow('box-a'), health: 'reachable', lastAttemptAt: 1 };
  const forward = recorder(() => okList([{ id: 'a1', ownerInstanceId: 'box-a' }]));

  // (a) the probe THROWS synchronously — reported, and the list is answered from the stored rows.
  const reports = [];
  const thrown = fakeRes();
  await fleet.fleetRouted('GET /api/recent-sessions', localJson({ sessions: [] }), recentSpec(), indexMedDeps({
    forward,
    machineRows: () => [row],
    ...freshDemandDeps({ probe: () => { throw new Error('probe exploded'); }, rows: () => [row], sessionScopeIds: () => [] }),
    report: (what, error) => reports.push(`${what}: ${error.message}`),
  }))({ headers: {} }, thrown, fleetUrl());
  assert.equal(thrown.state.status, 200, 'a probe fault is never a failed list');
  assert.deepEqual(thrown.json().machines.map((entry) => [entry.machine_id, entry.status]), [
    ['ctm-self', 'ok'],
    ['box-a', 'ok'],
  ]);
  assert.deepEqual(reports, ['threw: probe exploded'], 'the fault is reported through the module sink');

  // (b) the probe never answers — the demand budget fires and the fan-out proceeds on the stored rows.
  const timers = fakeTimers();
  const stalled = fakeRes();
  const timedOut = [];
  const pending = fleet.fleetRouted('GET /api/recent-sessions', localJson({ sessions: [] }), recentSpec(), indexMedDeps({
    forward,
    machineRows: () => [row],
    ...freshDemandDeps({ probe: () => new Promise(() => {}), rows: () => [row], sessionScopeIds: () => [] }),
    report: (what, error) => timedOut.push(`${what}: ${error.message}`),
    ...timers,
  }))({ headers: {} }, stalled, fleetUrl());

  await flushAll();
  assert.deepEqual([...timers.armedDelays()], [fleet.FLEET_DEMAND_PROBE_MS],
    'the probe is awaited at most FLEET_DEMAND_PROBE_MS');
  assert.equal(timers.fire(), true);
  await pending;
  assert.equal(stalled.state.status, 200, 'the fan-out ran on the stored rows');
  assert.deepEqual(stalled.json().machines.map((entry) => [entry.machine_id, entry.status]), [
    ['ctm-self', 'ok'],
    ['box-a', 'ok'],
  ]);
  assert.deepEqual(timedOut, ['exceeded 2500ms: demand_probe_timeout'], 'the timeout is reported');
  assert.equal(timers.queueSize(), 0, 'no timer leaked past the fan-out');
});

/**
 * The rule's own fence, pinned: the row the SIGNED PEER LANE serves by itself — a pinned `peer.memberKey`
 * plus relay origins and NO dial address of its own — is not a demand candidate at all.
 *
 * Why this is a rule and not an optimisation (measured, tests-integration/fleet-relay-only-member.test.js
 * — 4/4 red with the first cut, 4/4 green on main): the probe PERSISTS the address it answered
 * on (`lib/machine-registry/parts/01-probe-agent.js:937-965`). For a relay-only row that address is the
 * member's RELAY ORIGIN, and the write also pins the member's own LAN url, which
 * `lib/member-dial-candidates.js` orders AHEAD of every relay origin. `lib/hub-bridge-peer.js` treats
 * that first candidate's failure as POST-WIRE (final), so the working relay origin is never tried and
 * the member's sessions disappear from the fleet list.
 */
function relayOnlyRow(instanceId) {
  return {
    instanceId,
    displayName: `box-${instanceId}`,
    url: '', // the member's own address is gone — the signed peer lane carries this row
    urls: [],
    lanTls: {},
    peer: { memberKey: `key-${instanceId}`, relayOrigins: ['https://relay.example:443'] },
    enabled: true,
    health: 'reachable',
    lastAttemptAt: 0,
  };
}

test('the relay-only peer row is fenced out of the demand candidates while every row with an address of its own is not', async () => {
  const now = 1_000_000;

  // The fence first, pure: one shape is excluded, three neighbouring shapes are not.
  const relayOnly = relayOnlyRow('box-relay');
  assert.equal(demand.isPeerRelayOnlyRow(relayOnly), true, 'no url, no pin, peer key + relay origin');
  assert.equal(
    demand.isPeerRelayOnlyRow({ ...relayOnlyRow('box-url'), url: 'http://box-url.example:3456' }),
    false, 'a row with its own url is still probed — that is the peer-box shape this rule exists for',
  );
  assert.equal(
    demand.isPeerRelayOnlyRow({ ...relayOnlyRow('box-pin'), lanTls: { fingerprint: 'ab'.repeat(32), urls: ['https://192.0.2.9:3456'] } }),
    false, 'a LAN pin (fingerprint) is an address of its own',
  );
  assert.equal(
    demand.isPeerRelayOnlyRow({ ...relayOnlyRow('box-keyless'), peer: { relayOrigins: ['https://relay.example:443'] } }),
    false, 'no pinned memberKey ⇒ not the peer lane`s row',
  );
  assert.equal(
    demand.isPeerRelayOnlyRow({ ...relayOnlyRow('box-noorigin'), peer: { memberKey: 'k' } }),
    false, 'no relay origin ⇒ nothing for the peer lane to dial',
  );
  assert.deepEqual(
    demand.demandCandidateIds(
      [relayOnly, { ...relayOnlyRow('box-url'), url: 'http://box-url.example:3456' }, { ...relayOnlyRow('box-keyless'), peer: {} }],
      { sessionScopeIds: () => [], selfInstanceId: 'ctm-self', now },
    ),
    ['box-url', 'box-keyless'],
    'the relay-only peer row is the ONE shape the demand probe leaves alone',
  );

  // ...then end to end through the fleet path: a registry holding ONLY the relay-only row probes
  // nothing at all, and the fan-out still serves that row over its own lane (the signed peer call).
  const calls = [];
  const probe = (ids) => { calls.push(ids); return Promise.resolve({ ok: true }); };
  const peerCalls = [];
  const peerCall = (call) => {
    peerCalls.push(call);
    return Promise.resolve({ ok: true, result: { status: 200, text: JSON.stringify({ sessions: [] }) } });
  };
  const forward = recorder(() => okList([]));
  const res = fakeRes();
  await fleet.fleetRouted('GET /api/recent-sessions', localJson({ sessions: [] }), recentSpec(), indexMedDeps({
    forward,
    peerCall,
    machineRows: () => [relayOnly],
    ...freshDemandDeps({ probe, rows: () => [relayOnly], sessionScopeIds: () => [], now: () => now }),
  }))({ headers: {} }, res, fleetUrl());

  assert.deepEqual(calls, [], 'nothing to probe — the peer lane resolves this row itself');
  assert.deepEqual(peerCalls.map((call) => call.targetRow.instanceId), ['box-relay'],
    'the fence narrows the PROBE only: the fan-out still dials the row, on its own signed lane');
  assert.deepEqual(forward.requests, [], 'the relay-only row is never dialled over plain pool-header HTTP');
  assert.deepEqual(res.json().machines.map((entry) => [entry.machine_id, entry.status]), [
    ['ctm-self', 'ok'],
    ['box-relay', 'ok'],
  ]);
});

// ---------------------------------------------------------------------------------------------
// The pool-identity proof — the dialable
// gate and the link lane. A pool member the hub holds a CONNECTED control link to is dialled over
// that link (op `fleet.list`) whatever its `machines` row health, and its entry is named
// `via:'hub_link'`. The hub map is stubbed through the require cache; no socket opens.
// ---------------------------------------------------------------------------------------------

/** Install a controlled lib/hub-bridge-box.js through the require cache; returns a restore fn. */
function stubHubBridgeBox({ liveHubMembers = () => [], call = () => { throw new Error('call not stubbed'); } } = {}) {
  const boxPath = require.resolve('../lib/hub-bridge-box');
  const saved = require.cache[boxPath];
  require.cache[boxPath] = { id: boxPath, filename: boxPath, loaded: true, exports: { liveHubMembers, call } };
  return () => { if (saved) require.cache[boxPath] = saved; else delete require.cache[boxPath]; };
}

test('a member with a connected link and an unreachable row is dialled over the link and listed via hub_link', async () => {
  const restore = stubHubBridgeBox({ liveHubMembers: () => [{ instanceId: 'box-link', displayName: 'Link Box' }] });
  try {
    const relays = [];
    const relayForward = (request) => {
      relays.push(request);
      return Promise.resolve(okList([{ id: 'link-1', ownerInstanceId: 'box-link', title: 'over the link' }]));
    };
    const deps = indexMedDeps({
      machineRows: () => [machine('box-link', { health: 'unreachable' })],
      relayForward,
      // A connected link member must NOT be dialled on the pool HTTP leg.
      forward: () => { throw new Error('a link member must be dialled over the link, not the pool HTTP leg'); },
    });
    const res = fakeRes();
    await fleet.fleetRouted('GET /api/recent-sessions', localJson({ sessions: [] }), recentSpec(), deps)({ headers: {} }, res, fleetUrl());
    const body = res.json();
    assert.equal(relays.length, 1, 'exactly one leg, on the link');
    assert.equal(relays[0].machine.instanceId, 'box-link');
    assert.equal(relays[0].route, 'GET /api/recent-sessions');
    const entry = body.machines.find((m) => m.machine_id === 'box-link');
    assert.equal(entry.status, 'ok', 'the linked member answered');
    assert.equal(entry.via, 'hub_link', 'the member is named as reached over the link');
    assert.ok(body.sessions.some((row) => row.id === 'link-1' && row.machine === 'box-link'), 'the link rows are merged');
    assert.equal(body.partial, false);
  } finally {
    restore();
  }
});

test('dialableMember/dialedOverLink read the row health and the link, and a disabled row is never dialled', () => {
  const restore = stubHubBridgeBox({ liveHubMembers: () => [{ instanceId: 'box-link' }] });
  try {
    assert.equal(fleet.dialableMember(machine('box-a')), true, 'a reachable row is dialable, unchanged');
    assert.equal(fleet.dialableMember(machine('box-off', { enabled: false })), false, 'a disabled row is never dialled');
    assert.equal(fleet.dialableMember(machine('box-link', { health: 'unreachable' })), true, 'the link makes an unreachable row dialable');
    assert.equal(fleet.dialableMember(machine('box-bare', { health: 'unreachable' })), false, 'an unreachable row with no link stays skipped');
    assert.equal(fleet.dialedOverLink(machine('box-link', { health: 'unreachable' })), true, 'a link-reached row is named');
    assert.equal(fleet.dialedOverLink(machine('box-a')), false, 'a reachable row is not a link row');
    assert.equal(fleet.dialedOverLink(null), false, 'a missing row is not a link row');
  } finally {
    restore();
  }
});

test('productionFleetRelayForward carries the fleet.list op over the link and normalises the answer', async () => {
  const seen = [];
  const restore = stubHubBridgeBox({
    call: (message) => {
      seen.push(message);
      if (message.machine === 'box-refuse') return Promise.resolve({ ok: false, error: { code: 'machine_unreachable', message: 'no lane' } });
      return Promise.resolve({ ok: true, result: { status: 200, text: '{"sessions":[{"id":"x"}]}' } });
    },
  });
  try {
    const ok = await fleet.productionFleetRelayForward({ machine: { instanceId: 'box-link' }, route: 'GET /api/recent-sessions', search: '?limit=50', deadlineMs: 2000 });
    assert.deepEqual(ok, { ok: true, status: 200, text: '{"sessions":[{"id":"x"}]}' });
    assert.deepEqual(seen[0], { op: 'fleet.list', machine: 'box-link', args: { route: 'GET /api/recent-sessions', query: '?limit=50' }, deadlineMs: 2000 });
    // A refusal is a per-member failure, never a throw — the SAME shape parseListLeg reads.
    const refused = await fleet.productionFleetRelayForward({ machine: { instanceId: 'box-refuse' }, route: 'r', search: '', deadlineMs: 2000 });
    assert.deepEqual(refused, { ok: false, code: 'machine_unreachable', error: 'no lane' });
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------------------------
// The fleet replica leg and the replica-sessions route
//
// Moved here from tests/box-replica-sessions.test.js (which must not require lib/fleet-session-lists,
// lib/fleet-session-list-routes or lib/api/pool-replica-sessions: those edges are what put it over the
// test-reach hub ratchet). The cases are unchanged; the only edits are the two helper names that
// collided in this file — `machine`→`replicaMember` and `fakeRes`→`replicaRes` — and `SELF`, which is
// already defined above with the identical value.
// ---------------------------------------------------------------------------------------------

const BOX_UUID = 'aaaaaaaa-1111-4111-8111-111111111111';
const BOX_NAME = 'test-box-a';
const AS_OF_MS = 1_700_000_000_000;

function replicaMember(instanceId) {
  return { instanceId, displayName: instanceId, url: `http://${instanceId}.example:3456`, enabled: true, health: 'reachable' };
}

function okSearch(rows) {
  return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ results: rows }) };
}

/** Fleet deps: one dialable member (`box-a`) that NEVER answers (the fan-out deadline settles it). */
function fleetDeps(replicaSearch, overrides = {}) {
  return {
    machineRows: () => [replicaMember('box-a')],
    localIdentity: () => ({ ...SELF }),
    localOwnerIds: () => new Set(),
    lastGood: fleet.createFleetLastGood(),
    forward: () => new Promise(() => {}),
    setTimeoutFn: (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
    clearTimeoutFn: (t) => clearTimeout(t),
    deadlineMs: 1,
    replicaSearch,
    ...overrides,
  };
}

function replicaPage(boxUuid, boxName, sessionId, title) {
  return { boxes: [{
    box_uuid: boxUuid, box_name: boxName, as_of_ms: AS_OF_MS, as_of: new Date(AS_OF_MS).toISOString(),
    rows: [{ sessionId, id: sessionId, title, source: 'replica', box_uuid: boxUuid, box_name: boxName, as_of_ms: AS_OF_MS, as_of: new Date(AS_OF_MS).toISOString(), _live: false, machine_id: boxUuid, machine_name: boxName }],
  }] };
}

test('fleet: an offline box is found in its replica and labelled', async () => {
  const localSearch = () => Promise.resolve({ results: [{ sessionId: 'test-session-live', title: 'Live copy' }] });
  const replicaSearch = () => Promise.resolve(replicaPage(BOX_UUID, BOX_NAME, 'test-session-replica', 'Offline title'));
  const body = await fleet.searchFleet(localSearch, 'title', { limit: 20 }, fleetDeps(replicaSearch));
  const ids = body.results.map((row) => row.sessionId);
  assert.ok(ids.includes('test-session-replica'), 'the offline box\'s replica row is listed');
  const row = body.results.find((r) => r.sessionId === 'test-session-replica');
  assert.equal(row.box_name, BOX_NAME);
  assert.equal(row.as_of, new Date(AS_OF_MS).toISOString());
  const entry = body.machines.find((m) => m.box_name === BOX_NAME || m.machine_id === BOX_UUID);
  assert.equal(entry.status, 'replica');
});

test('fleet: a replica row with the same id as a LIVE row loses to the live row', async () => {
  const localSearch = () => Promise.resolve({ results: [] });
  // The offline member also answers live with the SAME id the replica carries.
  const deps = fleetDeps(
    () => Promise.resolve(replicaPage(BOX_UUID, BOX_NAME, 'test-session-1', 'Replica title')),
    { forward: (request) => Promise.resolve(okSearch([{ sessionId: 'test-session-1', ownerInstanceId: 'box-a', title: 'Live title' }])) },
  );
  const body = await fleet.searchFleet(localSearch, 'title', { limit: 20 }, deps);
  const rows = body.results.filter((row) => row.sessionId === 'test-session-1');
  assert.equal(rows.length, 1, 'deduped by session id');
  assert.equal(rows[0].title, 'Live title', 'the live row wins');
});

test('fleet: MEMDA_BOX_DB_REPLICA=0 means no replica leg at all', async () => {
  // The DEFAULT replica search (never injected — an injected `replicaSearch` bypasses the flag gate in
  // resolveFleetDeps) is replaced by a recorder that WOULD return a row. With the flag off,
  // resolveFleetDeps must build NO replicaSearch at all, so the recorder is never called and no replica
  // row appears; removing the gate would call it and surface the row, failing both assertions. The
  // flag-on pass first proves the recorder is live (otherwise "no row" would be vacuous).
  const boxReplica = require('../lib/box-replica-sessions');
  const original = boxReplica.searchLiveReplicaSessions;
  const calls = [];
  boxReplica.searchLiveReplicaSessions = async (args) => {
    calls.push(args);
    return replicaPage(BOX_UUID, BOX_NAME, 'test-session-replica', 'Offline title');
  };
  const saved = process.env.MEMDA_BOX_DB_REPLICA;
  const localSearch = () => Promise.resolve({ results: [] });
  try {
    process.env.MEMDA_BOX_DB_REPLICA = '1';
    const on = await fleet.searchFleet(localSearch, 'title', { limit: 20 }, fleetDeps(undefined));
    assert.equal(calls.length, 1, 'the flag on builds and calls the default replica search');
    assert.ok(on.results.some((row) => row.sessionId === 'test-session-replica'),
      'the default replica search’s row reaches the merged answer');

    calls.length = 0;
    process.env.MEMDA_BOX_DB_REPLICA = '0';
    const off = await fleet.searchFleet(localSearch, 'title', { limit: 20 }, fleetDeps(undefined));
    assert.equal(calls.length, 0, 'the flag off builds NO replica search — the default is never called');
    assert.equal(off.results.some((row) => row.source === 'replica'), false, 'and no replica row appears');
    assert.deepEqual(off.results, []);
  } finally {
    boxReplica.searchLiveReplicaSessions = original;
    if (saved === undefined) delete process.env.MEMDA_BOX_DB_REPLICA;
    else process.env.MEMDA_BOX_DB_REPLICA = saved;
  }
});

// --- the route ----------------------------------------------------------------------------------

function replicaRes() {
  return {
    status: 0, body: null, headersSent: false,
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(payload) { this.body = JSON.parse(payload); },
    setHeader() {},
  };
}

test('route: GET /api/pool/replica-sessions/:box/:session returns the page, owner-authorized', async () => {
  const res = replicaRes();
  api.configure({
    page: async (args) => ({ ok: true, found: true, box_uuid: args.boxUuid, session_id: args.sessionId, box_name: BOX_NAME, as_of: new Date(AS_OF_MS).toISOString(), as_of_ms: AS_OF_MS, items: [{ text: 'hi' }], messages: [{ text: 'hi' }] }),
    refuseNonOwner: () => false,
    replicaEnabled: () => true,
  });
  const url = new URL('http://x/api/pool/replica-sessions/' + BOX_UUID + '/test-session-1?offset=0&limit=10');
  await api.handler({}, res, url, { 1: BOX_UUID, 2: 'test-session-1' });
  assert.equal(res.status, 200);
  assert.equal(res.body.box_uuid, BOX_UUID);
  assert.equal(res.body.session_id, 'test-session-1');
  assert.equal(res.body.items[0].text, 'hi');
  assert.equal(api.ROUTE_RE.test('/api/pool/replica-sessions/' + BOX_UUID + '/test-session-1'), true);
});

test('route: the ID-ONLY form (_/:session) resolves the box and returns its page', async () => {
  const seen = [];
  const res = replicaRes();
  api.configure({
    page: async (args) => { seen.push(args); return { ok: true, found: true, box_uuid: BOX_UUID, box_name: BOX_NAME, session_id: args.sessionId, as_of_ms: AS_OF_MS, as_of: new Date(AS_OF_MS).toISOString(), items: [{ text: 'hi' }], messages: [{ text: 'hi' }] }; },
    refuseNonOwner: () => false,
    replicaEnabled: () => true,
  });
  const url = new URL('http://x/api/pool/replica-sessions/_/test-session-1?offset=0&limit=5');
  await api.handler({}, res, url, { 1: '_', 2: 'test-session-1' });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].boxUuid, '', 'the `_` sentinel means "the lib resolves the box from the replicas"');
  assert.equal(seen[0].sessionId, 'test-session-1');
  assert.equal(res.body.box_name, BOX_NAME, 'the resolved box is what labels the page');
  assert.equal(api.ROUTE_RE.test('/api/pool/replica-sessions/_/test-session-1'), true, 'one regex serves both forms');
  assert.deepEqual(api.ROUTE_RE.exec('/api/pool/replica-sessions/_/test-session-1').slice(1), ['_', 'test-session-1']);
});

test('route: a peer principal is refused, and the flag off answers 404', async () => {
  const refused = replicaRes();
  api.configure({ refuseNonOwner: (req, res) => { res.writeHead(403, {}); res.end('{"ok":false,"code":"owner_only"}'); return true; }, replicaEnabled: () => true });
  await api.handler({}, refused, new URL('http://x/api/pool/replica-sessions/' + BOX_UUID + '/s'), { 1: BOX_UUID, 2: 's' });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'owner_only');

  const off = replicaRes();
  api.configure({ refuseNonOwner: () => false, replicaEnabled: () => false });
  await api.handler({}, off, new URL('http://x/api/pool/replica-sessions/' + BOX_UUID + '/s'), { 1: BOX_UUID, 2: 's' });
  assert.equal(off.status, 404);
  assert.equal(off.body.code, 'box_replica_disabled');
});
