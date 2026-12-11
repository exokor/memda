'use strict';

// The three Recent-session reads follow the Computers filter through the EXISTING
// machine proxy — GET /api/recent-sessions, GET /api/sessions/search and GET /api/session/messages.
//
//   With ?machine=<box> (or X-CTM-Machine) each route is answered by the box's own handler
//          through lib/remote-machine-proxy.js `machineRouted(route, local)`, passing its EXACT
//          `METHOD /pathname` route key; the local handler does not run.
//          Without ?machine= the local handler runs unchanged (same status, same body).
//   An unknown/unreachable box yields the proxy's own 404 machine_unknown / 502
//          machine_unreachable / 503 peer_credential_missing bodies verbatim — no new error shapes.
//
// Everything here is hermetic: the three rows are driven through the REAL router (`dispatchApi`)
// and the REAL lib/api/sessions.js handlers, and the REAL lib/remote-machine-proxy.js hook runs
// with its dependencies injected via its own `configure()` seam (registry, peer headers, fetch,
// fleet record). No server, no port, no db, no real data dir. No process.env writes.

const test = require('node:test');
const assert = require('node:assert/strict');

const proxy = require('../lib/remote-machine-proxy');
const sessionsApi = require('../lib/api/sessions');
const { dispatchApi } = require('../lib/api-router');

const HUB_ID = 'hub-instance-1';
const BOX_ID = 'svg-box-1';
const BOX_NAME = 'Studio Box';
const BOX_ROW = Object.freeze({
  instanceId: BOX_ID,
  displayName: BOX_NAME,
  url: 'http://127.0.0.1:9',
  enabled: true,
  health: 'reachable',
});

// [route key, real pathname, the local handler's tag] — the three rows lib/api/sessions.js wraps,
// in route-table order (the order register() sees them).
const ROWS = [
  ['GET /api/recent-sessions', '/api/recent-sessions', 'apiRecentSessions'],
  ['GET /api/session/messages', '/api/session/messages', 'apiSessionMessages'],
  ['GET /api/sessions/search', '/api/sessions/search', 'apiSessionSearch'],
];

const STATE = { routesSeen: [], localCalls: [], fetchCalls: [] };
let realMachineRouted = null;

// ---------------------------------------------------------------------------------------------
// The world the routes and the proxy read
// ---------------------------------------------------------------------------------------------

function localAnswer(tag, res) {
  STATE.localCalls.push(tag);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, local: tag }));
}

/**
 * The proxy's own dependency seam (`configure()`) — the stub this file drives. `fetchImpl` is the
 * only thing a routed request reaches; the local handlers only ever run when it is NOT called.
 */
function stubProxy({
  machines = [BOX_ROW],
  fetchImpl,
  buildPeerControlHeaders = () => ({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'hub' }),
} = {}) {
  proxy.configure({
    env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'hub' },
    localInstanceId: HUB_ID,
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    buildPeerControlHeaders,
    fetchImpl,
    // A real fleet-hub.json read would touch the data dir; the assertions here never depend on
    // a bundle being in flight, so pin it to "no record".
    fleetUpdateFor: async () => null,
  });
}

function jsonResponse(status, payload) {
  return {
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => JSON.stringify(payload),
  };
}

function fakeReq(method, headers) {
  return { method, headers: headers || {}, on() {} };
}

function fakeRes() {
  return {
    statusCode: null,
    headers: null,
    body: null,
    raw: null,
    headersSent: false,
    writableEnded: false,
    on() {},
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers || {};
      this.headersSent = true;
      return this;
    },
    end(text) {
      this.raw = text === undefined ? '' : String(text);
      try { this.body = JSON.parse(this.raw); } catch { this.body = null; /* expected: a non-JSON body */ }
      this.writableEnded = true;
    },
  };
}

/** Drive a request exactly as server.js does: the real router, the real handler. */
async function drive(pathname, { method = 'GET', headers } = {}) {
  const res = fakeRes();
  const handled = await dispatchApi(fakeReq(method, headers), res, new URL(`http://127.0.0.1${pathname}`));
  return { handled, res };
}

/** Capture the hub's own `[remote-proxy]` trace while one dispatch runs. */
async function captureProxyLog(run) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map((a) => String(a)).join(' ')); };
  try {
    return { result: await run(), lines: lines.filter((line) => line.startsWith('[remote-proxy] ')) };
  } finally {
    console.warn = original;
  }
}

function reset() {
  STATE.localCalls.length = 0;
  STATE.fetchCalls.length = 0;
}

test.before(() => {
  sessionsApi.configure({
    // The perf wrapper is transparent here; the local handlers below are the tags the assertions read.
    _perfWrap: (name, fn) => fn,
    apiRecentSessions: (req, res) => localAnswer('apiRecentSessions', res),
    apiSessionMessages: (req, res) => localAnswer('apiSessionMessages', res),
    apiSessionSearch: (req, res) => localAnswer('apiSessionSearch', res),
  });
  // Record the exact route key each row hands the shared wrapper, then run the REAL wrapper: the
  // spy is transparent, so every assertion below is still about lib/remote-machine-proxy.js.
  realMachineRouted = proxy.machineRouted;
  proxy.machineRouted = (route, local) => {
    STATE.routesSeen.push(route);
    return realMachineRouted(route, local);
  };
  // The router is a module-level singleton: register() runs exactly once per process.
  sessionsApi.register();
});

test.after(() => {
  if (realMachineRouted) proxy.machineRouted = realMachineRouted;
  proxy.configure(null);
  sessionsApi.configure({});
});

// ---------------------------------------------------------------------------------------------
// Route keys + the routed/local split
// ---------------------------------------------------------------------------------------------

test('each of the three rows is registered through machineRouted with its exact route key', () => {
  assert.deepEqual(STATE.routesSeen, ROWS.map(([route]) => route));
  for (const [route] of ROWS) {
    assert.ok(proxy.PROXIED_ROUTES.includes(route), `${route} must be in PROXIED_ROUTES`);
  }
});

for (const [route, pathname, tag] of ROWS) {
  test(`${route} with ?machine= is answered by the box; the local handler (${tag}) does not run`, async () => {
    reset();
    stubProxy({
      fetchImpl: (target) => {
        STATE.fetchCalls.push(target);
        return jsonResponse(200, { ok: true, from: 'box', pathname: new URL(target).pathname });
      },
    });
    const { handled, res } = await drive(`${pathname}?machine=${BOX_ID}`);
    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, from: 'box', pathname });
    // The box's body is returned verbatim, and the hub's own protocol field never reaches it.
    assert.equal(STATE.fetchCalls.length, 1, 'exactly one forward');
    assert.equal(STATE.fetchCalls[0], `${BOX_ROW.url}${pathname}`, '?machine= is stripped from the forwarded URL');
    assert.deepEqual(STATE.localCalls, [], 'the local handler must not run for a routed request');
  });

  test(`${route} with the X-CTM-Machine header is routed the same way`, async () => {
    reset();
    stubProxy({ fetchImpl: () => jsonResponse(200, { ok: true, from: 'box' }) });
    const { res } = await drive(pathname, { headers: { 'x-ctm-machine': BOX_ID } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.from, 'box', 'the header spelling routes exactly like ?machine=');
    assert.deepEqual(STATE.localCalls, []);
  });

  test(`${route} without ?machine= runs the local handler unchanged`, async () => {
    reset();
    stubProxy({ fetchImpl: () => { throw new Error('must not be called without ?machine='); } });
    const { res } = await drive(pathname);
    assert.deepEqual(STATE.fetchCalls, [], 'no forward without ?machine=');
    assert.deepEqual(STATE.localCalls, [tag]);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, local: tag });
  });
}

// ---------------------------------------------------------------------------------------------
// The proxy's own bodies, verbatim
// ---------------------------------------------------------------------------------------------

for (const [route, pathname, tag] of ROWS) {
  test(`${route} with an unknown box is the proxy's 404 machine_unknown body, not the local handler`, async () => {
    reset();
    let fetched = 0;
    stubProxy({ fetchImpl: () => { fetched += 1; throw new Error('must not be dialled'); } });
    const { res } = await drive(`${pathname}?machine=nope`);
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.body, {
      ok: false,
      code: 'machine_unknown',
      error: 'Unknown machine: nope',
      machine: 'nope',
    }, 'the 404 body is the proxy\'s own, unchanged');
    assert.equal(fetched, 0, 'nothing is dialled for an unknown machine');
    assert.deepEqual(STATE.localCalls, [], `the local handler (${tag}) must not run`);
  });

  test(`${route} against an unreachable box is the proxy's 502 machine_unreachable body`, async () => {
    reset();
    stubProxy({ fetchImpl: () => { throw new Error('ECONNREFUSED'); } });
    const { result, lines } = await captureProxyLog(() => drive(`${pathname}?machine=${BOX_ID}`));
    assert.equal(result.res.statusCode, 502);
    assert.equal(result.res.body.code, 'machine_unreachable');
    assert.equal(result.res.body.machine, BOX_ID);
    assert.equal(result.res.body.machineName, BOX_NAME, 'the copy can name the machine');
    assert.match(result.res.body.error, /Studio Box/);
    assert.deepEqual(STATE.localCalls, [], `the local handler (${tag}) must not run`);
    // The trace names the EXACT route key the hook was handed.
    assert.equal(lines.length, 1, `exactly one [remote-proxy] line: ${JSON.stringify(lines)}`);
    assert.match(lines[0], new RegExp(`^\\[remote-proxy\\] GET ${pathname.replace(/\//g, '\\/')} machine=${BOX_ID} status=502 `));
  });

  test(`${route} with no peer credential is the proxy's 503 peer_credential_missing body`, async () => {
    reset();
    stubProxy({ fetchImpl: () => { throw new Error('must not be dialled'); }, buildPeerControlHeaders: () => null });
    const { res } = await drive(`${pathname}?machine=${BOX_ID}`);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'peer_credential_missing', 'its own code, never machine_unreachable');
    assert.equal(res.body.machine, BOX_ID);
    assert.equal(res.body.machineName, BOX_NAME);
    assert.equal(res.body.box_updating, undefined, 'a credential refusal is not a fleet-update 502');
    assert.deepEqual(STATE.localCalls, [], `the local handler (${tag}) must not run`);
  });
}
