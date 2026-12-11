'use strict';

// @test-inputs: ../lib/peer-direct-rows.js ../lib/session-context-locator.js

// The box-side row presentation that
// the pool session search, the session-context locator and the fleet session lists run their machine
// rows through.
//
// directRow rewrites a NON-coordinator's `.localhost` forward row that publishes a pinned LAN
//        https address; every other input is returned unchanged (coordinator, flag off, non-forward
//        url, missing/invalid fingerprint, no https LAN url).
// searchSessionsAnywhere dials the sibling at its LAN url and the leg is `ok`.
// A coordinator's legs dial `row.url` exactly as before.
//
// Everything is injected or stubbed and no port is bound: the locator's DEFAULT `machineRows` is
// exercised by stubbing `require.cache` for lib/remote-machine-catalog.js (the way this module's
// production rows are read), with every other dep injected.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isCoordinator,
  isForwardRowUrl,
  directRow,
  directRows,
} = require('../lib/peer-direct-rows');
const {
  searchSessionsAnywhere,
  machineLabel,
} = require('../lib/session-context-locator');

const FINGERPRINT = 'a'.repeat(64);
const LAN_URL = 'https://box-b.lan.invalid:3556';
const LAN_URL_2 = 'https://box-b.lan.invalid:3557';
const FORWARD_URL = 'http://box-b.localhost:3556';
const SELF = { instanceId: 'ctm-self', displayName: 'self-host' };

/** A box's registry row exactly as the hub copies it: the hub ssh forward plus the LAN advertisement. */
function lanRow(overrides = {}) {
  return {
    instanceId: 'box-b',
    displayName: 'Box B',
    url: FORWARD_URL,
    enabled: true,
    health: 'down',
    lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL, LAN_URL_2] },
    ...overrides,
  };
}

function machine(instanceId, { health = 'reachable', url = `http://${instanceId}.example:3456` } = {}) {
  return { instanceId, displayName: `box-${instanceId}`, url, enabled: true, health };
}

function recorder(respond) {
  const requests = [];
  const forward = (request) => {
    requests.push(request);
    return Promise.resolve(respond(request.machine, request));
  };
  forward.requests = requests;
  return forward;
}

function okBody(body) {
  return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(body) };
}

/** A recorded timer: the fan-out's ONE deadline is never a real one, and never spins the loop. */
function recordedTimer() {
  const armed = [];
  return {
    armed,
    setTimeoutFn: (fn, ms) => { armed.push({ fn, ms }); return { unref() {} }; },
    clearTimeoutFn: () => {},
  };
}

function searchDeps(overrides = {}) {
  return {
    localIdentity: () => ({ ...SELF }),
    searchLocal: () => Promise.resolve({ ok: true, results: [] }),
    readLocal: () => Promise.resolve({ ok: true, sessions: [], messages: [] }),
    getMirrorSessionMachine: () => null,
    now: () => Date.now(),
    ...overrides,
  };
}

/**
 * Run `fn` with a module's exports replaced (lib/remote-machine-catalog.js has no injection seam on
 * the locator's DEFAULT path, so its cache entry is the stub) and restore it afterwards. AWAITS
 * `fn`, so an async caller keeps the stub in place for its whole fan-out.
 */
async function withStubbedModule(resolvedPath, exportsStub, fn) {
  const original = require.cache[resolvedPath];
  require.cache[resolvedPath] = { id: resolvedPath, filename: resolvedPath, loaded: true, exports: exportsStub };
  try {
    return await fn();
  } finally {
    if (original) require.cache[resolvedPath] = original;
    else delete require.cache[resolvedPath];
  }
}

const CATALOG_PATH = require.resolve('../lib/remote-machine-catalog');
const POPULATION_PATH = require.resolve('../lib/population-configuration');

/** The production "this box is NOT a coordinator" answer (a configured pool naming another machine). */
function notCoordinator() {
  return { configured: true, assignment: { coordinatorIds: ['machine-h'] } };
}

// =============================================================================================
// isForwardRowUrl / directRow / directRows
// =============================================================================================

test('isForwardRowUrl is true for a `localhost`/`*.localhost` host and false for everything else', () => {
  assert.equal(isForwardRowUrl('http://box-b.localhost:3556'), true);
  assert.equal(isForwardRowUrl('http://BOX-B.LOCALHOST:3556/api/x'), true);
  assert.equal(isForwardRowUrl('http://localhost:3556'), true);
  assert.equal(isForwardRowUrl('https://localhost'), true);
  assert.equal(isForwardRowUrl('http://a.b.localhost:3556'), true, 'any host ending in .localhost is a forward');
  for (const url of ['http://box-b.lan.invalid:3556', 'http://box-b.example:3556',
    'http://my-localhost:3556', 'not a url', '', null, undefined, 42]) {
    assert.equal(isForwardRowUrl(url), false, `${JSON.stringify(url)} is not a forward row`);
  }
});

test('on a NON-coordinator a `.localhost` row with a pinned LAN https url is presented at that url and dialable', () => {
  const row = lanRow();
  const out = directRow(row, { coordinator: false, enabled: true });

  assert.equal(out.url, LAN_URL, 'the first https LAN url is the dial target');
  assert.deepEqual(out.urls, [LAN_URL, LAN_URL_2], 'the https LAN advertisement travels with the row');
  assert.equal(out.health, 'reachable', 'the leg’s own result decides the status, not a copied health');
  assert.equal(out.directLan, true);
  assert.equal(out.instanceId, 'box-b');
  assert.equal(out.displayName, 'Box B');
  assert.deepEqual(out.lanTls, row.lanTls, 'the pin travels with the row, so the dial stays pinned');
  assert.equal(row.url, FORWARD_URL, 'the caller’s row is never mutated');
});

test('the first HTTPS lanTls url wins even when the list opens with a non-https entry', () => {
  const out = directRow(lanRow({
    lanTls: { fingerprint: FINGERPRINT, urls: ['http://box-b.lan.invalid:3556', LAN_URL] },
  }), { coordinator: false, enabled: true });
  assert.equal(out.url, LAN_URL);
  assert.deepEqual(out.urls, [LAN_URL]);
});

test('a COORDINATOR’s row is returned unchanged', () => {
  const row = lanRow();
  assert.equal(directRow(row, { coordinator: true, enabled: true }), row);
});

test('with the lane OFF every row is returned unchanged', () => {
  const row = lanRow();
  assert.equal(directRow(row, { coordinator: false, enabled: false }), row);
});

test('a non-forward url is returned unchanged', () => {
  const row = lanRow({ url: 'http://box-b.lan.invalid:3556' });
  assert.equal(directRow(row, { coordinator: false, enabled: true }), row);
});

test('a missing or invalid fingerprint is returned unchanged', () => {
  const cases = [
    lanRow({ lanTls: undefined }),
    lanRow({ lanTls: null }),
    lanRow({ lanTls: {} }),
    lanRow({ lanTls: { urls: [LAN_URL] } }),
    lanRow({ lanTls: { fingerprint: '', urls: [LAN_URL] } }),
    lanRow({ lanTls: { fingerprint: 'abc', urls: [LAN_URL] } }),
    lanRow({ lanTls: { fingerprint: 'a'.repeat(63), urls: [LAN_URL] } }),
    lanRow({ lanTls: { fingerprint: 'a'.repeat(65), urls: [LAN_URL] } }),
    lanRow({ lanTls: { fingerprint: 'z'.repeat(64), urls: [LAN_URL] } }),
    lanRow({ lanTls: { fingerprint: 12345, urls: [LAN_URL] } }),
  ];
  for (const row of cases) {
    assert.equal(directRow(row, { coordinator: false, enabled: true }), row, JSON.stringify(row.lanTls));
  }
});

test('a LAN block with no https url is returned unchanged', () => {
  const cases = [
    lanRow({ lanTls: { fingerprint: FINGERPRINT, urls: [] } }),
    lanRow({ lanTls: { fingerprint: FINGERPRINT, urls: ['http://box-b.lan.invalid:3556'] } }),
    lanRow({ lanTls: { fingerprint: FINGERPRINT, urls: [null, '', 'ws://box-b.lan.invalid:3556'] } }),
    lanRow({ lanTls: { fingerprint: FINGERPRINT, urls: 'https://box-b.lan.invalid:3556' } }),
  ];
  for (const row of cases) {
    assert.equal(directRow(row, { coordinator: false, enabled: true }), row, JSON.stringify(row.lanTls));
  }
});

test('a non-object row is handed back as given', () => {
  assert.equal(directRow(null, { coordinator: false, enabled: true }), null);
  assert.equal(directRow(undefined, { coordinator: false, enabled: true }), undefined);
  assert.equal(directRow('box-b', { coordinator: false, enabled: true }), 'box-b');
});

test('directRows reads CTM_PEER_DIRECT — 0 leaves every row exactly as it was', () => {
  const rows = [lanRow(), machine('box-c')];
  const previous = process.env.CTM_PEER_DIRECT;
  try {
    process.env.CTM_PEER_DIRECT = '0';
    const off = directRows(rows, { isCoordinator: () => false });
    assert.deepEqual(off, rows, 'the flag off restores the pre-change rows byte for byte');
    assert.equal(off[0], rows[0], 'not even a copy is made');

    process.env.CTM_PEER_DIRECT = '1';
    const on = directRows(rows, { isCoordinator: () => false });
    assert.equal(on[0].url, LAN_URL);
    assert.equal(on[0].directLan, true);
    assert.equal(on[1], rows[1], 'a row with no LAN advertisement is untouched');
  } finally {
    if (previous === undefined) delete process.env.CTM_PEER_DIRECT;
    else process.env.CTM_PEER_DIRECT = previous;
  }
});

test('directRows leaves every row alone on a coordinator and on an unreadable coordinator answer', () => {
  const rows = [lanRow()];
  assert.deepEqual(directRows(rows, { isCoordinator: () => true }), rows);
  assert.deepEqual(directRows(rows, { isCoordinator: () => { throw new Error('unreadable'); } }), rows);
  // A non-array input is an empty list, never a throw.
  assert.deepEqual(directRows(null, { isCoordinator: () => false }), []);
});

test('isCoordinator is true only when the assignment names this machine', () => {
  const deps = (view) => ({ selfIdentity: () => ({ instanceId: 'ctm-self' }), currentPopulationConfiguration: () => view });

  assert.equal(isCoordinator(deps({ configured: false, assignment: null })), false, 'unconfigured');
  assert.equal(isCoordinator(deps({ configured: true, assignment: null })), false, 'no assignment');
  assert.equal(isCoordinator(deps({ configured: true, assignment: { coordinatorIds: ['machine-h'] } })), false, 'not named');
  assert.equal(isCoordinator(deps({ configured: true, assignment: { coordinatorIds: ['machine-h', 'ctm-self'] } })), true);
  assert.equal(isCoordinator(deps(null)), false, 'a null view');
  assert.equal(isCoordinator({ currentPopulationConfiguration: () => { throw new Error('unreadable'); } }), false, 'a read fault');
  assert.equal(isCoordinator({ selfIdentity: () => ({}), currentPopulationConfiguration: () => ({ configured: true, assignment: { coordinatorIds: ['ctm-self'] } }) }), false,
    'an unnamed machine can never be a coordinator');
});

// =============================================================================================
// The pool search dials the sibling at its LAN url
// =============================================================================================

test('searchSessionsAnywhere dials a directRows sibling at its LAN url and the leg is ok', async () => {
  const forward = recorder(() => okBody({ ok: true, results: [{ session_id: 's-b', title: 'on B' }] }));
  const result = await searchSessionsAnywhere({ query: 'parser', limit: 5, env: {} }, searchDeps({
    forward,
    machineRows: () => directRows([lanRow()], { isCoordinator: () => false, peerDirectEnabled: () => true }),
    ...recordedTimer(),
  }));

  assert.equal(forward.requests.length, 1, 'the one sibling is dialled exactly once');
  assert.equal(forward.requests[0].machine.url, LAN_URL, 'dialled at the pinned LAN address, not the hub forward');
  assert.equal(forward.requests[0].machine.directLan, true);
  assert.equal(result.machines[1].status, 'ok', 'the leg’s own result is its status');
  assert.equal(result.machines[1].machine_name, 'Box B');
  assert.deepEqual(result.results.map((row) => row.session_id), ['s-b']);
});

test('the locator’s DEFAULT machineRows is directRows — a health-"down" forward row is still dialled at its LAN url', async () => {
  const rows = [lanRow({ health: 'down' })]; // the copied hub health the box would otherwise skip on
  const forward = recorder(() => okBody({ ok: true, results: [{ session_id: 's-b', title: 'on B' }] }));

  const result = await withStubbedModule(CATALOG_PATH, { machineRows: () => rows }, async () => withStubbedModule(
    POPULATION_PATH,
    { currentPopulationConfiguration: notCoordinator },
    () => searchSessionsAnywhere({ query: 'parser', limit: 5, env: {} }, searchDeps({
      forward,
      // machineRows is deliberately NOT injected: this is the production default path.
      ...recordedTimer(),
    })),
  ));

  assert.equal(forward.requests.length, 1, 'the health-"down" sibling is dialled, not skipped');
  assert.equal(forward.requests[0].machine.url, LAN_URL);
  assert.equal(result.machines[1].status, 'ok');
  assert.equal(result.machines[1].machine_id, 'box-b');
  assert.equal(machineLabel(forward.requests[0].machine), 'Box B');
});

test('a sibling with no LAN advertisement keeps today’s status — the hub forward is never dialled', async () => {
  const rows = [lanRow({ lanTls: undefined, health: 'down' })];
  const forward = recorder(() => okBody({ ok: true, results: [] }));

  const result = await withStubbedModule(CATALOG_PATH, { machineRows: () => rows }, async () => withStubbedModule(
    POPULATION_PATH,
    { currentPopulationConfiguration: notCoordinator },
    () => searchSessionsAnywhere({ query: 'parser', limit: 5, env: {} }, searchDeps({
      forward,
      ...recordedTimer(),
    })),
  ));

  assert.equal(forward.requests.length, 0, 'an unreachable, unpinned sibling is never dialled');
  assert.equal(result.machines[1].status, 'skipped', 'exactly today’s partial-result status');
});

// =============================================================================================
// A coordinator is unchanged
// =============================================================================================

test('on a coordinator the legs dial row.url exactly as before', async () => {
  const row = machine('box-a'); // a reachable sibling whose url is a plain (non-forward) origin
  const forward = recorder(() => okBody({ ok: true, results: [{ session_id: 's-a', title: 'on A' }] }));

  const result = await searchSessionsAnywhere({ query: 'parser', limit: 5, env: {} }, searchDeps({
    forward,
    machineRows: () => directRows([row, lanRow({ health: 'reachable' })], { isCoordinator: () => true, peerDirectEnabled: () => true }),
    ...recordedTimer(),
  }));

  assert.equal(forward.requests.length, 2);
  assert.deepEqual(forward.requests.map((request) => request.machine.url), [row.url, FORWARD_URL],
    'a coordinator dials the rows it was given, forward url included');
  assert.deepEqual(forward.requests.map((request) => request.machine.directLan), [undefined, undefined]);
  assert.deepEqual(result.machines.map((entry) => entry.status), ['ok', 'ok', 'ok']);
});

test('with CTM_PEER_DIRECT=0 the pool search dials the row url exactly as before', async () => {
  const row = lanRow({ health: 'reachable' });
  const forward = recorder(() => okBody({ ok: true, results: [{ session_id: 's-b', title: 'on B' }] }));
  const previous = process.env.CTM_PEER_DIRECT;
  try {
    process.env.CTM_PEER_DIRECT = '0';
    const result = await searchSessionsAnywhere({ query: 'parser', limit: 5, env: {} }, searchDeps({
      forward,
      machineRows: () => directRows([row], { isCoordinator: () => false }),
      ...recordedTimer(),
    }));
    assert.equal(forward.requests[0].machine.url, FORWARD_URL);
    assert.equal(result.machines[1].status, 'ok');
  } finally {
    if (previous === undefined) delete process.env.CTM_PEER_DIRECT;
    else process.env.CTM_PEER_DIRECT = previous;
  }
});

// =============================================================================================
// the fleet lists' default rows
// =============================================================================================

test('a fleet list’s member leg dials the sibling at its LAN url too', async () => {
  const { searchFleet } = require('../lib/fleet-session-lists');
  const rows = [lanRow({ health: 'down' })];
  const forward = recorder(() => okBody({ ok: true, results: [] }));
  // The route's own spec contract (rowId/select/limitOf/rowsKey) — the merge path is not what this
  // test is about, so it is the smallest spec `searchFleet` accepts.
  const spec = {
    rowsKey: 'results',
    rowId: (row) => String(row.id || row.session_id || ''),
    limitOf: () => 50,
    select: (list, { limit }) => list.slice(0, limit),
  };

  await withStubbedModule(CATALOG_PATH, { machineRows: () => rows }, async () => withStubbedModule(
    POPULATION_PATH,
    { currentPopulationConfiguration: notCoordinator },
    () => searchFleet(
      () => Promise.resolve({ ok: true, results: [] }),
      'parser',
      {},
      {
        spec,
        forward,
        localIdentity: () => ({ ...SELF }),
        localOwnerIds: () => new Set(),
        env: {},
        ...recordedTimer(),
      },
    ),
  ));

  assert.equal(forward.requests.length, 1, 'the health-"down" sibling is dialled, not skipped');
  assert.equal(forward.requests[0].machine.url, LAN_URL);
});
