'use strict';

// @test-inputs: ../lib/remote-machine-proxy.js ../lib/api/access-methods.js ../lib/api-router.js ../lib/access-methods.js ../lib/member-dial-candidates.js ../lib/peer-transport.js ../lib/loopback-dial.js ../lib/remote-machine-create.js

// GET /api/access-methods
// is MACHINE-ROUTED — a hub reads a peer box's descriptor for `?machine=<peer>` (or X-CTM-Machine)
// exactly as it reads its own, through lib/remote-machine-proxy.js. The route string is in
// PROXIED_ROUTES, and lib/api/access-methods.js wraps its handler in the `_machineRouted` shape.
//
// Tier: INTEGRATION, and HERMETIC. The REAL proxy module is driven directly with an injected machine
// registry and an injected fetch, so the routing decision, the header leg and the verbatim-response
// contract all run for real — but no peer is dialled, no port is bound and no request leaves the
// process. (The repository's full two-instance live pattern — two real CTM servers on leased ports —
// lives in tests-integration/remote-machine-proxy.test/; it pairs real boxes and is far heavier
// than this test needs, which is only the routing contract for this one route.)

const { test } = require('node:test');
const assert = require('node:assert/strict');

const proxy = require('../lib/remote-machine-proxy');
const api = require('../lib/api/access-methods');

const ROUTE = 'GET /api/access-methods';
const BOX_ROW = Object.freeze({
  instanceId: 'box-1',
  displayName: 'Studio Box',
  url: 'http://127.0.0.1:9',
  enabled: true,
  health: 'reachable',
});

function fakeReq({ method = 'GET', url = '/', headers = {} } = {}) {
  return { method, url, headers };
}

function fakeRes() {
  const res = {
    status: null, headers: null, body: '', headersSent: false, ended: false,
    writeHead(status, headers) { res.status = status; res.headers = headers || {}; res.headersSent = true; return res; },
    end(chunk) { if (chunk !== undefined) res.body += String(chunk); res.ended = true; },
  };
  return res;
}

/** A Response double carrying the peer's JSON body, as the proxy's verbatim contract expects. */
function jsonResponse(status, payload) {
  return {
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => JSON.stringify(payload),
  };
}

function hookDeps(overrides = {}) {
  return {
    env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'hub' },
    localInstanceId: 'hub-instance-1',
    registry: { listMachines: () => ({ machines: [BOX_ROW], hubNetworkSuspect: false }) },
    buildPeerControlHeaders: () => ({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'hub' }),
    ...overrides,
  };
}

test('GET /api/access-methods is a proxied route and resolves as machine-routed', () => {
  assert.ok(proxy.PROXIED_ROUTES.includes(ROUTE), 'the route string must be in PROXIED_ROUTES');
  const routed = fakeReq({ url: '/api/access-methods?machine=box-1' });
  assert.equal(proxy.isMachineRouted(routed, new URL(`http://hub${routed.url}`)), true);
  const headerRouted = fakeReq({ url: '/api/access-methods', headers: { 'X-CTM-Machine': 'box-1' } });
  assert.equal(proxy.isMachineRouted(headerRouted, new URL('http://hub/api/access-methods')), true);
  const local = fakeReq({ url: '/api/access-methods' });
  assert.equal(proxy.isMachineRouted(local, new URL('http://hub/api/access-methods')), false);
});

test('?machine=<peer> returns the PEER descriptor, verbatim, routing field stripped', async () => {
  const descriptor = {
    schema: 1,
    instanceId: 'box-1',
    checkedAt: 42,
    outboundOnly: false,
    methods: [{ id: 'lan_listener', label: 'Local network', kind: 'switch', state: 'on' }],
    conflicts: [],
    changes: [],
  };
  let dialledUrl = null;
  const fetchImpl = async (url) => { dialledUrl = String(url); return jsonResponse(200, descriptor); };

  const req = fakeReq({ url: '/api/access-methods?machine=box-1' });
  const res = fakeRes();
  const handled = await proxy.maybeProxyMachineRequest(req, res, new URL('http://hub/api/access-methods?machine=box-1'), {
    route: ROUTE,
    deps: hookDeps({ fetchImpl }),
  });

  assert.equal(handled, true, 'the hook fully answered the request');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), descriptor, 'the box payload is returned verbatim');
  assert.ok(dialledUrl.includes('/api/access-methods'), `dialled ${dialledUrl}`);
  assert.ok(!dialledUrl.includes('machine='), 'the routing field is the hub protocol, stripped before the dial');
  assert.ok(dialledUrl.includes('127.0.0.1:9'), 'dialled the box row url');
});

test('a request that names no machine, or names THIS instance, is the local handler job', async () => {
  for (const url of ['/api/access-methods', '/api/access-methods?machine=hub-instance-1']) {
    const req = fakeReq({ url });
    const res = fakeRes();
    const handled = await proxy.maybeProxyMachineRequest(req, res, new URL(`http://hub${url}`), {
      route: ROUTE,
      deps: hookDeps(),
    });
    assert.equal(handled, false, `${url} must fall through to the local handler`);
    assert.equal(res.headersSent, false, 'nothing may be written to the response');
  }
});

test('an unknown machine is the proxy\'s own 404 machine_unknown, never the local descriptor', async () => {
  const req = fakeReq({ url: '/api/access-methods?machine=nope' });
  const res = fakeRes();
  const handled = await proxy.maybeProxyMachineRequest(req, res, new URL('http://hub/api/access-methods?machine=nope'), {
    route: ROUTE,
    deps: hookDeps(),
  });
  assert.equal(handled, true);
  assert.equal(res.status, 404);
  assert.equal(JSON.parse(res.body).code, 'machine_unknown');
});

test('the route module registers exactly the five proxied rows (the GET read + the four writes)', () => {
  api.register();
  const routes = require('../lib/api-router').listRegisteredRoutes().filter((r) => r.group === 'access-methods');
  assert.deepEqual(routes, [
    { group: 'access-methods', method: 'GET', kind: 'exact', spec: '/api/access-methods' },
    { group: 'access-methods', method: 'POST', kind: 'exact', spec: '/api/access-methods/preview' },
    { group: 'access-methods', method: 'POST', kind: 'exact', spec: '/api/access-methods/apply' },
    { group: 'access-methods', method: 'POST', kind: 'exact', spec: '/api/access-methods/confirm' },
    { group: 'access-methods', method: 'POST', kind: 'exact', spec: '/api/access-methods/rollback' },
  ]);
});

test('the route wrapper (api.machineRouted) runs the LOCAL handler when no machine is named', async () => {
  api.configure({ remoteMachineProxy: proxy });
  const res = fakeRes();
  let called = 0;
  const wrapped = api.machineRouted('GET /api/access-methods', async () => { called += 1; });
  await wrapped(fakeReq({ url: '/api/access-methods' }), res, new URL('http://hub/api/access-methods'));
  assert.equal(called, 1, 'the local handler answered');
  assert.equal(res.headersSent, false, 'and nothing was written by the proxy leg');
});
