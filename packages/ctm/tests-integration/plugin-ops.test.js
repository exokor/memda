'use strict';

// Routing and auth coverage
// for packages/ctm/lib/api/plugin-ops.js.
//
// Every external call is injected through the module's documented `deps` seam, so this file wires
// no machine registry, no peer proxy, no Memda client and no identity store — and it never binds a
// port. The auth half rides the REAL rule table and the REAL authorize()/resolveAuthContext()
// pipeline (same shapes tests/peer-control-auth.test.js uses for every other peerControl row).

const assert = require('node:assert/strict');
const test = require('node:test');

const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { resolveAuthContext } = require('../lib/auth-context');
const { ALL_SCOPES, authorize, getHttpAuthRule } = require('../lib/auth-rules');
const { listRegisteredRoutes } = require('../lib/api-router');
const pluginOps = require('../lib/api/plugin-ops');

// Additions below need the shared plugin fixtures (a mkdtemp data dir, the real
// `override`-rewrites-`get` config seam, the plugin-host fixtures) and its silent logger.
const {
  silentLogger, writeFixturePlugin, loadFixturePlugin, makeFixtureNetworkAdapter, makeFixtureListener, makeFixtureSocket,
} = require('../tests/helpers/plugin-network-fixture');

const ROUTE = 'POST /api/plugins/ops';

/** A response recorder: the module's own `_send` is exercised when `sendJsonResponse` is absent. */
function fakeRes() {
  return {
    statusCode: null,
    headers: null,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk); return this; },
  };
}

/** Drive the real handler with a JSON body and the given deps; returns `{ status, payload }`. */
async function post(body, deps = {}) {
  const res = fakeRes();
  let seen = null;
  await pluginOps.handlePluginOps(
    { method: 'POST', url: '/api/plugins/ops' },
    res,
    {
      readJsonRequestBody: async () => body,
      sendJsonResponse: (_res, status, payload) => { seen = { status, payload }; },
      ...deps,
    },
  );
  // Fall back to the module's own writer whenever the caller did not inject one.
  return seen || { status: res.statusCode, payload: res.body ? JSON.parse(res.body) : null };
}

/** A deps bundle whose every seam is a spy, overridable per test. */
function fakeDeps(overrides = {}) {
  const calls = { local: [], forward: [], machineRows: 0, localMachine: 0 };
  const deps = {
    calls,
    localMachine: async () => { calls.localMachine += 1; return { instanceId: 'hub-mac', displayName: 'hub-mac', role: 'hub' }; },
    machineRows: () => { calls.machineRows += 1; return ROWS; },
    callLocalMemda: async (req) => { calls.local.push(req); return { ok: true, result: { from: 'local-memda' } }; },
    forward: async (req) => {
      calls.forward.push(req);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, result: { from: 'peer-ctm' } }) };
    },
    ...overrides,
  };
  return deps;
}

const ROWS = [
  { instanceId: 'box-a', displayName: 'box-a.test', url: 'http://192.0.2.9:3456' },
  { instanceId: 'hub-mac', displayName: 'hub-mac', url: 'http://192.0.2.5:3456' },
];

// ---------------------------------------------------------------------------------------------
// Routing

test('scope local runs the local Memda call and never resolves an owner or forwards', async () => {
  const deps = fakeDeps();
  const answer = await post({ pluginId: 'voice', op: 'search', args: { q: 'hi' }, owner: 'box-a', scope: 'local' }, deps);

  assert.deepEqual(answer.payload, { ok: true, result: { from: 'local-memda' } });
  assert.equal(deps.calls.local.length, 1, 'exactly one local Memda call');
  const [localCall] = deps.calls.local;
  assert.equal(localCall.pluginId, 'voice');
  assert.equal(localCall.op, 'search');
  assert.deepEqual(localCall.args, { q: 'hi' });
  assert.equal(localCall.deadlineMs, pluginOps.DEFAULT_TIMEOUT_MS, '8000 ms, the row\'s documented budget');
  assert.ok(localCall.signal instanceof AbortSignal, 'the caller gets a cancellation signal');
  assert.equal(deps.calls.forward.length, 0, 'a local request is terminal — never forwarded');
  assert.equal(deps.calls.localMachine, 0, 'a local request needs no owner resolution');
  assert.equal(deps.calls.machineRows, 0, 'a local request reads no machine registry');
});

test('scope local never forwards even when the owner names ANOTHER machine (no recursion)', async () => {
  const deps = fakeDeps({
    localMachine: async () => ({ instanceId: 'box-a', displayName: 'box-a', role: 'hub' }),
  });
  const answer = await post({ pluginId: 'voice', op: 'search', args: {}, owner: 'hub-mac', scope: 'local' }, deps);

  assert.equal(answer.payload.ok, true);
  assert.equal(deps.calls.local.length, 1);
  assert.equal(deps.calls.forward.length, 0, 'the receiver runs the op; it is the only hop allowed to fan out');
  assert.equal(deps.calls.localMachine, 0);
});

test('scope forward on the hub with owner = a machine row → ONE forwardMachineHttp, body scope local', async () => {
  const deps = fakeDeps();
  const answer = await post({ pluginId: 'voice', op: 'search', args: { q: 'x' }, owner: 'box-a', scope: 'forward' }, deps);

  assert.deepEqual(answer.payload, { ok: true, result: { from: 'peer-ctm' } });
  assert.equal(deps.calls.forward.length, 1, 'exactly one forwarded request');
  assert.equal(deps.calls.local.length, 0, 'the peer machine runs the op, not this one');
  const [request] = deps.calls.forward;
  assert.equal(request.method, 'POST');
  assert.equal(request.pathname, '/api/plugins/ops');
  assert.equal(request.search, '');
  assert.deepEqual(request.machine, ROWS[0], 'the machine row from the registry, not a hand-built URL');
  assert.deepEqual(JSON.parse(request.body), {
    pluginId: 'voice', op: 'search', args: { q: 'x' }, owner: 'box-a', scope: 'local',
  }, 'the forwarded body is the SAME request with scope flipped to local');
  assert.deepEqual(request.deps, { timeoutMs: pluginOps.DEFAULT_TIMEOUT_MS });
});

test('a displayName with an FQDN suffix in the registry row still matches the bare spec', async () => {
  const deps = fakeDeps();
  const answer = await post({ pluginId: 'voice', op: 'search', args: {}, owner: 'BOX-A', scope: 'forward' }, deps);
  assert.equal(answer.payload.ok, true);
  assert.equal(deps.calls.forward.length, 1, 'case-insensitive, FQDN-tolerant match');
});

test('scope forward whose owner IS this machine runs locally and forwards nothing', async () => {
  const deps = fakeDeps();
  const answer = await post({ pluginId: 'voice', op: 'search', args: {}, owner: 'hub-mac', scope: 'forward' }, deps);
  assert.deepEqual(answer.payload, { ok: true, result: { from: 'local-memda' } });
  assert.equal(deps.calls.local.length, 1);
  assert.equal(deps.calls.forward.length, 0);
});

test("scope forward with owner 'hub' on the hub machine runs locally", async () => {
  const deps = fakeDeps();
  const answer = await post({ pluginId: 'voice', op: 'search', args: {}, owner: 'hub', scope: 'forward' }, deps);
  assert.equal(answer.payload.ok, true);
  assert.equal(deps.calls.local.length, 1);
  assert.equal(deps.calls.forward.length, 0);
});

test('scope forward on a BOX with a foreign owner → owner_unreachable, no call made', async () => {
  const deps = fakeDeps({
    localMachine: async () => ({ instanceId: 'hub-mac', displayName: 'hub-mac', role: 'box' }),
  });
  const answer = await post({ pluginId: 'voice', op: 'search', args: {}, owner: 'box-a', scope: 'forward' }, deps);
  assert.deepEqual(answer.payload, { ok: false, code: 'owner_unreachable', detail: 'box→hub forwarding is WP-8b' });
  assert.equal(deps.calls.forward.length, 0);
  assert.equal(deps.calls.local.length, 0);
});

test('a forward that fails is DATA with HTTP 200 — owner_unreachable, never a 500', async () => {
  const deps = fakeDeps({
    forward: async () => ({ ok: false, code: 'machine_unreachable', error: 'connect ECONNREFUSED 192.0.2.9:3456' }),
  });
  const answer = await post({ pluginId: 'voice', op: 'search', args: {}, owner: 'box-a', scope: 'forward' }, deps);
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.ok, false);
  assert.equal(answer.payload.code, 'owner_unreachable');
  assert.match(answer.payload.detail, /ECONNREFUSED/);
});

test('a forward whose peer answers a non-JSON body is owner_unreachable too', async () => {
  const deps = fakeDeps({
    forward: async () => ({ ok: true, status: 200, contentType: 'text/html', text: '<html>nope</html>' }),
  });
  const answer = await post({ pluginId: 'voice', op: 'search', args: {}, owner: 'box-a', scope: 'forward' }, deps);
  assert.deepEqual(answer.payload, { ok: false, code: 'owner_unreachable', detail: 'forward_bad_json' });
});

test('a local Memda answer is passed through unflattened (ok false keeps its own code)', async () => {
  const deps = fakeDeps({
    callLocalMemda: async () => ({ ok: false, code: 'not_owner', detail: 'this machine does not own voice:search' }),
  });
  const answer = await post({ pluginId: 'voice', op: 'search', args: {}, scope: 'local' }, deps);
  assert.deepEqual(answer.payload, { ok: false, code: 'not_owner', detail: 'this machine does not own voice:search' });
});

test('a local Memda that throws or overruns the deadline is owner_unreachable, never a rejection', async () => {
  const throwing = await post({ pluginId: 'voice', op: 'search', args: {}, scope: 'local' }, fakeDeps({
    callLocalMemda: async () => { throw new Error('memda is down'); },
  }));
  assert.equal(throwing.status, 200);
  assert.deepEqual(throwing.payload, { ok: false, code: 'owner_unreachable', detail: 'memda is down' });

  const hanging = await post({ pluginId: 'voice', op: 'search', args: {}, scope: 'local' }, fakeDeps({
    // Inject the clock: the deadline fires on the next microtask instead of shrinking a real timeout.
    setTimeoutFn: (fn) => { queueMicrotask(fn); return 1; },
    clearTimeoutFn: () => {},
    callLocalMemda: () => new Promise(() => {}),
  }));
  assert.equal(hanging.status, 200);
  assert.equal(hanging.payload.ok, false);
  assert.equal(hanging.payload.code, 'owner_unreachable');
  assert.equal(hanging.payload.detail, 'timeout');
});

test('a malformed body is the only 400; a missing field is invalid_input, still JSON', async () => {
  const bad = await post('not-an-object', fakeDeps());
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.payload, { ok: false, code: 'invalid_input' });

  const unparsable = await post(null, fakeDeps({
    readJsonRequestBody: async () => { throw new Error('Unexpected token'); },
  }));
  assert.equal(unparsable.status, 400);
  assert.deepEqual(unparsable.payload, { ok: false, code: 'invalid_json' });

  const noOp = await post({ pluginId: 'voice', scope: 'local' }, fakeDeps());
  assert.equal(noOp.status, 400);
  assert.deepEqual(noOp.payload, { ok: false, code: 'invalid_input' });
});

test('an unexpected fault inside owner resolution is still an owner_unreachable JSON body', async () => {
  const answer = await post({ pluginId: 'voice', op: 'search', args: {}, owner: 'x', scope: 'forward' }, fakeDeps({
    localMachine: async () => { throw new Error('identity store exploded'); },
  }));
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.ok, false);
  assert.equal(answer.payload.code, 'owner_unreachable');
  assert.match(answer.payload.detail, /identity store exploded/);
});

test('the default writer answers a JSON content type on every path', async () => {
  const res = fakeRes();
  await pluginOps.handlePluginOps(
    { method: 'POST', url: '/api/plugins/ops' },
    res,
    { readJsonRequestBody: async () => ({ pluginId: 'voice', op: 'search', scope: 'local' }), callLocalMemda: async () => ({ ok: true, result: 1 }) },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(res.body), { ok: true, result: 1 });
});

// ---------------------------------------------------------------------------------------------
// owner-spec rule (shared verbatim with packages/agent/lib/plugin-remote.js and the op registration)

test('owner-spec rule: instanceId / displayName / FQDN / hub, with an unanswerable identity as null', () => {
  const { isOwnerSpec } = pluginOps;
  const hub = { instanceId: 'hub-mac', displayName: 'hub-mac.internal', role: 'hub' };
  const box = { instanceId: 'box-a', displayName: 'box-a.test', role: 'box' };

  assert.equal(isOwnerSpec(hub, 'hub-mac'), true);
  assert.equal(isOwnerSpec(hub, 'HUB-MAC.internal'), true);
  assert.equal(isOwnerSpec(box, 'box-a'), true, "an FQDN displayName matches a bare spec by 'spec + .'");
  assert.equal(isOwnerSpec(hub, 'box-a'), false);
  assert.equal(isOwnerSpec(hub, 'hub'), true);
  assert.equal(isOwnerSpec(box, 'hub'), false);

  assert.equal(isOwnerSpec({ instanceId: '', displayName: '', role: 'unknown' }, 'hub'), null, 'an unknown role cannot answer the hub question');
  assert.equal(isOwnerSpec({ instanceId: '', displayName: '', role: 'hub' }, 'hub-mac'), null, 'no identity ⇒ no answer, never a false match');
  assert.equal(isOwnerSpec(hub, ''), null);
  assert.equal(isOwnerSpec(null, 'hub'), null);
});

test('machineRows(): only a non-hub spec resolves to a row, by instanceId or displayName', () => {
  assert.equal(pluginOps.findMachineRow(ROWS, 'box-a'), ROWS[0]);
  assert.equal(pluginOps.findMachineRow(ROWS, 'BOX-A.TEST'), ROWS[0]);
  assert.equal(pluginOps.findMachineRow(ROWS, 'hub'), null, "'hub' names no registry row — it is a role");
  assert.equal(pluginOps.findMachineRow(ROWS, 'nobody'), null);
  assert.equal(pluginOps.findMachineRow(null, 'box-a'), null);
});

// ---------------------------------------------------------------------------------------------
// The route is registered, and the auth wall refuses a non-peer non-loopback caller

test('register() puts POST /api/plugins/ops in the route table exactly once', () => {
  pluginOps.register();
  const matches = listRegisteredRoutes().filter((row) => row.spec === '/api/plugins/ops');
  assert.deepEqual(matches, [{ group: 'plugin-ops', method: 'POST', kind: 'exact', spec: '/api/plugins/ops' }]);
  assert.equal(pluginOps.ROUTE_PATH, '/api/plugins/ops');
});

test('the auth row carries peerControl and the neighbouring mutation tuple', () => {
  const rule = getHttpAuthRule('POST', '/api/plugins/ops');
  assert.ok(rule, 'POST /api/plugins/ops must have a rule row — a route with no row is refused for a non-loopback caller, not opened');
  assert.equal(rule.peerControl, true, 'loopback Memda and peer CTMs reach it through the peer bearer');
  assert.equal(rule.scope, 'admin', 'a user/device token still needs admin scope');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.loopbackOnly, undefined, 'a peer CTM is never loopback — the row must not be loopbackOnly');
  assert.notEqual(rule.reach, 'read', 'reach links are not the transport here (untagged rows stay out of a reach plan)');
});

test('a non-peer, non-loopback caller is refused (401 without a bearer, 403 with a lesser one)', () => {
  const rule = getHttpAuthRule('POST', '/api/plugins/ops');

  // Real pipeline: an off-box socket with no token at all.
  const anonymous = resolveAuthContext(
    { method: 'POST', url: '/api/plugins/ops', headers: { host: 'hub-mac:3456' }, socket: { remoteAddress: '10.0.0.9' } },
    new URL('http://hub-mac:3456/api/plugins/ops'),
    { config: {}, env: {}, getAuthToken: () => null, isLocalhost: isLoopbackRequest },
  );
  assert.equal(anonymous.authenticated, false);
  assert.equal(anonymous.isLoopback, false, 'an off-box caller is never loopback');
  const denied = authorize(anonymous, rule, { enforceStepUp: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 401);
  assert.equal(denied.code, 'unauthorized');

  // A plain read-scoped remote principal: the peerControl flag is not a scope bypass.
  const readRemote = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: false };
  const insufficient = authorize(readRemote, rule, { enforceStepUp: true });
  assert.equal(insufficient.ok, false);
  assert.equal(insufficient.status, 403);
  assert.equal(insufficient.code, 'insufficient_scope');

  // A device token with admin still reaches it (the row widens nothing, but does not narrow either).
  assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: new Set(['admin']), stepUpFresh: false }, rule).ok, true);
});

test('loopback Memda and the peer bearer are both admitted', () => {
  const rule = getHttpAuthRule('POST', '/api/plugins/ops');

  const loopback = resolveAuthContext(
    { method: 'POST', url: '/api/plugins/ops', headers: { host: '127.0.0.1:3456' }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1:3456/api/plugins/ops'),
    { config: {}, env: {}, getAuthToken: () => null, isLocalhost: isLoopbackRequest },
  );
  assert.equal(loopback.isLoopback, true);
  assert.equal(authorize({ ...loopback, scopes: new Set(ALL_SCOPES) }, rule, { enforceStepUp: true }).ok, true);

  // The peer bearer: a machine credential holding the peer-control scope, never loopback.
  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['peer-control', 'sync']), stepUpFresh: false };
  assert.equal(authorize(peer, rule, { enforceStepUp: true }).ok, true, 'the peer skips the passkey ceremony it cannot perform');
  assert.equal(peer.scopes.has('admin'), false, 'the row is reached by the FLAG, not by an admin expansion');
});

// ── Generic plugin seams ───────────────────────────────────────
// (the plugin machine-access seam.)
// Every fixture is the shared helper's own: no test here names an in-tree plugin, so this file still
// holds in a tree whose plugins/ directory is empty or absent, and each test writes only under
// mkdtemp paths.

test('disabling one plugin listener closes admission and only its own marked sockets', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const pluginIngress = require('../lib/plugin-ingress');
  const pluginNetwork = require('../lib/plugin-network');
  const pluginHost = require('@memda/shared/plugin-host');
  const dirA = writeFixturePlugin(fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-a-')), 'fixture-a');
  const dirB = writeFixturePlugin(fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-b-')), 'fixture-b');
  pluginHost.setHostAdapters({ network: makeFixtureNetworkAdapter(t), ingress: pluginIngress.ingressControlAdapter });
  // One load owns the host: two plugins, so a foreign id can be tested inside the same registry.
  const status = pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: `${dirA},${dirB}` }, home: dirA, repoRoot: dirA, logger: silentLogger, force: true });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['fixture-a', 'active'], ['fixture-b', 'active']]);
  pluginIngress.resetIngressAdmissionForTests();
  t.after(() => {
    pluginIngress.resetIngressAdmissionForTests();
    pluginHost.resetPluginHost();
    pluginHost.clearHostAdapters();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  const aServer = makeFixtureListener(path.join(os.tmpdir(), 'fixture-a.sock'));
  const bServer = makeFixtureListener(path.join(os.tmpdir(), 'fixture-b.sock'));
  pluginIngress.attachIngressListener(aServer, { pluginId: 'fixture-a', listenerId: 'edge', dataDir: os.tmpdir(), logger: silentLogger });
  pluginIngress.attachIngressListener(bServer, { pluginId: 'fixture-b', listenerId: 'edge', dataDir: os.tmpdir(), logger: silentLogger });

  const aSocket = makeFixtureSocket();
  const bSocket = makeFixtureSocket();
  aServer.server.emit('connection', aSocket);
  bServer.server.emit('connection', bSocket);
  assert.equal(aSocket[pluginIngress.INGRESS_PLUGIN].pluginId, 'fixture-a', 'an admitted socket carries its own listener mark');
  assert.equal(pluginIngress.isIngressAdmissionOpen('fixture-a', 'edge'), true, 'admission starts open');

  const result = await pluginIngress.ingressControlAdapter.setEnabled('fixture-a', 'edge', false);
  assert.deepEqual(result, { enabled: false, closedConnections: 1 });
  assert.equal(aSocket.destroyed, true, "the plugin's own marked socket is closed");
  assert.equal(bSocket.destroyed, false, 'another plugin’s socket on the same listener id is untouched');
  assert.equal(pluginIngress.isIngressAdmissionOpen('fixture-a', 'edge'), false);

  // Admission is closed: a later connection is refused and is never marked remote.
  const late = makeFixtureSocket();
  aServer.server.emit('connection', late);
  assert.equal(late.destroyed, true);
  assert.equal(late[pluginIngress.INGRESS_PLUGIN], undefined, 'a refused socket is never marked remote');
  assert.equal(bSocket.destroyed, false);

  // Re-enabling admits again; an unknown listener id is refused outright.
  assert.deepEqual(await pluginIngress.ingressControlAdapter.setEnabled('fixture-a', 'edge', true), { enabled: true, closedConnections: 0 });
  const admitted = makeFixtureSocket();
  aServer.server.emit('connection', admitted);
  assert.equal(admitted.destroyed, false, 'enable re-opens admission');
  await assert.rejects(pluginIngress.setIngressEnabled('fixture-a', 'not-mine', false), (error) => error.code === 'plugin_listener_unknown');

  // The same listener id under another plugin is a DIFFERENT listener: closing it destroys that
  // plugin's sockets only, and leaves the first plugin's admission open with its socket alive.
  const bLate = makeFixtureSocket();
  bServer.server.emit('connection', bLate);
  assert.deepEqual(await pluginIngress.ingressControlAdapter.setEnabled('fixture-b', 'edge', false), { enabled: false, closedConnections: 2 });
  assert.equal(bSocket.destroyed, true);
  assert.equal(bLate.destroyed, true);
  assert.equal(admitted.destroyed, false, 'another plugin’s listener keeps its own admitted sockets');
  assert.equal(pluginIngress.isIngressAdmissionOpen('fixture-a', 'edge'), true);
});

test('the plugin’s own public URL is withdrawable, and a failed activation rolls back', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const pluginNetwork = require('../lib/plugin-network');
  const pluginIngress = require('../lib/plugin-ingress');
  const publicUrls = require('../lib/public-urls');
  const pluginHost = require('@memda/shared/plugin-host');
  publicUrls._resetForTests();
  t.after(() => { publicUrls._resetForTests(); pluginNetwork.resetPluginNetworkForTests(); });

  pluginHost.setHostAdapters({ network: makeFixtureNetworkAdapter(t), ingress: pluginIngress.ingressControlAdapter });
  loadFixturePlugin(t, 'fixture-provider');
  assert.deepEqual(publicUrls.publicUrls(), ['https://box.r.example.test'], 'the registered provider is the machine’s public URL');
  assert.deepEqual(publicUrls.listPublicUrlProviderNames(), ['plugin:fixture-provider:canonical']);

  // Turning the plugin off takes its own address away and leaves every other provider alone.
  publicUrls.registerPublicUrlProvider('operator', () => 'https://operator.example.test');
  assert.deepEqual(publicUrls.publicUrls(), ['https://box.r.example.test', 'https://operator.example.test']);
  assert.equal(pluginNetwork.unregisterPublicUrlProvider('fixture-provider', 'canonical'), true);
  assert.deepEqual(publicUrls.publicUrls(), ['https://operator.example.test']);

  // A plugin whose activate() throws has its provider withdrawn by the host rollback.
  const flaky = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-flaky-'));
  // The manifest value in package.json is required (the module export alone is not enough).
  fs.writeFileSync(path.join(flaky, 'package.json'),
    JSON.stringify({ name: 'fixture-flaky', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(flaky, 'index.js'), `module.exports = { id: 'fixture-flaky', apiVersion: 1, activate(api) {
  api.network.registerPublicUrlProvider('canonical', () => 'https://flaky.r.example.test');
  throw new Error('boom');
} };`);
  const status = pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: flaky }, home: flaky, repoRoot: flaky, logger: silentLogger, force: true });
  assert.equal(status.plugins[0].status, 'failed');
  assert.deepEqual(publicUrls.publicUrls(), ['https://operator.example.test'], 'the rolled-back provider left no URL behind');
  fs.rmSync(flaky, { recursive: true, force: true });
});

// ── Durable origin admission, boot-primed identity, status invalidation ──

test('the published admission value tracks real owners, and a lone ledger row admits nothing', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const fx = require('../tests/helpers/plugin-network-fixture');
  const dataDir = fx.makeDataDir(t, 'fixture-ledger-');
  // The REAL seam, not a constant: the old code re-read this on every publish, re-importing its own
  // overlay so a released origin stayed admitted forever (the defect this test reproduces).
  const serverConfig = fx.mutableServerConfig('https://explicit.example.test');
  const adapter = fx.makeAdapter(dataDir, serverConfig);
  const configValue = () => serverConfig.value;

  await adapter.allowOrigin('relay', 'https://shared.example.test');
  assert.equal(configValue(), 'https://explicit.example.test,https://shared.example.test');
  assert.equal(serverConfig.published.at(-1).name, 'CTM_ALLOWED_ORIGINS');
  assert.match(serverConfig.published.at(-1).reason, /plugin-owned/);
  await adapter.allowOrigin('other-plugin', 'https://shared.example.test');
  await adapter.loadLedger();
  assert.deepEqual(adapter.listLedgerOwners('https://shared.example.test'), ['plugin:other-plugin', 'plugin:relay']);
  assert.deepEqual(adapter.listOriginOwners('https://shared.example.test'), ['plugin:other-plugin', 'plugin:relay'], 'two owners');
  assert.equal(fs.statSync(path.join(dataDir, 'plugin-origins.json')).mode & 0o777, 0o600, 'the ledger is owner-only');

  await adapter.releaseOrigin('relay', 'https://shared.example.test');
  assert.equal(configValue(), 'https://explicit.example.test,https://shared.example.test', 'the remaining owner keeps it admitted');
  assert.deepEqual(adapter.listLedgerOwners('https://shared.example.test'), ['plugin:other-plugin'], 'one owner leaves');
  assert.deepEqual(adapter.listOriginOwners('https://shared.example.test'), ['plugin:other-plugin'], 'only its own');

  await adapter.releaseOrigin('other-plugin', 'https://shared.example.test');
  assert.equal(configValue(), 'https://explicit.example.test', 'the LAST owner releasing removes it from admission');
  assert.equal(adapter.isOriginAllowed('https://shared.example.test'), false);
  assert.equal(adapter.isOriginAllowed('https://explicit.example.test'), true, 'the explicit entry is never removed');

  // A deliberate EXTERNAL edit is honoured (the difference from what we last wrote is applied).
  serverConfig.override('CTM_ALLOWED_ORIGINS', 'https://explicit.example.test,https://added.example.test', 'operator edit');
  assert.equal(adapter.isOriginAllowed('https://added.example.test'), true, 'an external addition is honoured');
  serverConfig.override('CTM_ALLOWED_ORIGINS', 'https://explicit.example.test', 'operator undo');
  assert.equal(adapter.isOriginAllowed('https://added.example.test'), false, 'an external removal is honoured');

  // Restart: rows are durable, but a row alone admits nothing — a plugin must register again.
  await adapter.allowOrigin('other-plugin', 'https://shared.example.test');
  serverConfig.value = 'https://explicit.example.test'; // what the next process boots with (we never write .env)
  const restarted = fx.makeAdapter(dataDir, serverConfig);
  await restarted.loadLedger();
  assert.deepEqual(restarted.listLedgerOwners('https://shared.example.test'), ['plugin:other-plugin']);
  assert.deepEqual(restarted.listAllowedOrigins(), [], 'the ledger is a record, not an admission source');
  assert.equal(restarted.isOriginAllowed('https://shared.example.test'), false);
  assert.equal(restarted.isOriginAllowed('https://explicit.example.test'), true, 'explicit config entries are retained');

  for (const bad of ['http://shared.example.test', 'https://user:pw@shared.example.test', 'https://shared.example.test/path', 'https://shared.example.test?q=1', 'shared.example.test']) {
    await assert.rejects(adapter.allowOrigin('relay', bad), (error) => error.code === 'plugin_origin_invalid', bad);
  }
});

test('a failed ledger write changes no admission and leaves the durable row alone', async (t) => {
  const fs = require('node:fs');
  const fx = require('../tests/helpers/plugin-network-fixture');
  const dataDir = fx.makeDataDir(t, 'fixture-ledger-fail-');
  const serverConfig = fx.mutableServerConfig('');
  const ok = fx.makeAdapter(dataDir, serverConfig);
  await ok.allowOrigin('relay', 'https://kept.example.test');

  // The promise API is what the adapter uses, so the failure injection spells the async methods.
  const fsImpl = { ...fs.promises, rename: async () => { const error = new Error('EROFS: read-only file system'); error.code = 'EROFS'; throw error; } };
  const failing = fx.makeAdapter(dataDir, serverConfig, { fsImpl });
  // A ledger whose mode cannot be pinned is refused, not accepted insecurely.
  const unpinnable = fx.makeAdapter(dataDir, serverConfig, {
    fsImpl: { ...fs.promises, chmod: async () => { const error = new Error('EPERM: chmod refused'); error.code = 'EPERM'; throw error; } },
  });
  await unpinnable.loadLedger();
  await assert.rejects(unpinnable.allowOrigin('relay', 'https://unpinnable.example.test'), /chmod refused/);
  assert.equal(unpinnable.isOriginAllowed('https://unpinnable.example.test'), false, 'an unpinnable ledger admits nothing');
  await failing.loadLedger();
  await assert.rejects(failing.allowOrigin('relay', 'https://never.example.test'), /EROFS/);
  assert.deepEqual(failing.listAllowedOrigins(), [], 'a mutation whose durable write failed admits nothing');
  assert.equal(failing.isOriginAllowed('https://never.example.test'), false);
  assert.deepEqual(failing.listLedgerOwners('https://never.example.test'), []);
  // The committed row from the first adapter is intact — a failed write cannot corrupt it.
  const reread = fx.makeAdapter(dataDir, serverConfig);
  await reread.loadLedger();
  assert.deepEqual(reread.listLedgerOwners('https://kept.example.test'), ['plugin:relay']);
});

test('api.instance.read is boot-primed only and names the gap instead of inventing an id', (t) => {
  const pluginHost = require('@memda/shared/plugin-host');
  const runtime = require('../lib/plugin-host-runtime');
  const fs = require('node:fs');
  const dataDir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'fixture-inst-'));
  runtime.configure({ getCachedInstanceId: () => null, getDataDir: () => dataDir, getHostname: () => 'box.example.test' });
  t.after(() => { runtime.resetForTests(); pluginHost.clearHostAdapters(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  runtime.install({ serverConfig: { get: () => '', override: () => {} } });
  assert.throws(() => pluginHost.getHostAdapters().instance.read(),
    (error) => error.code === 'instance_identity_not_ready', 'an unprimed identity is a named refusal');
  assert.ok(pluginHost.getStatus().features.includes('instance-v1'), 'the adapter makes the feature servable');

  runtime.configure({ getCachedInstanceId: () => 'fixture-instance' });
  assert.deepEqual(pluginHost.getHostAdapters().instance.read(), {
    instanceId: 'fixture-instance', dataDir, hostname: 'box.example.test', outboundOnly: false,
  });
});

test('follow-up: the api.instance.read fallback reads an established id and never mints', (t) => {
  const pluginHost = require('@memda/shared/plugin-host');
  const runtime = require('../lib/plugin-host-runtime');
  const access = require('../lib/instance-identity-access');
  const fs = require('node:fs');
  const path = require('node:path');
  const dataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fixture-nomint-'));
  t.after(() => { runtime.resetForTests(); pluginHost.clearHostAdapters(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  // The fallback is the injected core handle: a row that exists is the answer ...
  const row = { instance_id: 'fixture-established' };
  runtime.configure({
    getCachedInstanceId: () => null,
    getCoreDb: () => ({ prepare: () => ({ get: () => row }) }),
    getDataDir: () => dataDir,
    getHostname: () => 'box.example.test',
  });
  runtime.install({ serverConfig: { get: () => '', override: () => {} } });
  assert.equal(pluginHost.getHostAdapters().instance.read().instanceId, 'fixture-established',
    'a cleared memo answers from the established row');

  // ... and a world with no row is the named gap, not a mint. Two independent proofs that nothing
  // minted: (1) the mint-capable identity accessor the adapter could otherwise reach is never called;
  // (2) the only statement the fallback prepares is a SELECT — no INSERT/UPDATE ever runs.
  const originalGetInstanceIdentity = access.getInstanceIdentity;
  let mintReads = 0;
  access.getInstanceIdentity = () => { mintReads += 1; return null; };
  const statements = [];
  try {
    runtime.configure({ getCoreDb: () => ({ prepare: (sql) => { statements.push(sql); return { get: () => undefined }; } }) });
    runtime.install({ serverConfig: { get: () => '', override: () => {} } });
    assert.throws(() => pluginHost.getHostAdapters().instance.read(),
      (error) => error.code === 'instance_identity_not_ready', 'no established row is still a named refusal');
  } finally {
    access.getInstanceIdentity = originalGetInstanceIdentity;
  }
  assert.equal(mintReads, 0, 'the fallback never reaches the mint-capable getInstanceIdentity');
  assert.ok(statements.length > 0 && statements.every((sql) => /^\s*SELECT\b/i.test(sql)),
    `the fallback only reads (prepared: ${JSON.stringify(statements)})`);
});

test('a plugin mutation invalidates cached access status; a read never does', () => {
  const { shouldInvalidateAccessStatus, PLUGIN_CLEANUP_INCOMPLETE_STATUS } = require('../lib/api-router');
  assert.equal(shouldInvalidateAccessStatus('POST', 200), true);
  assert.equal(shouldInvalidateAccessStatus('post', 201), true);
  assert.equal(shouldInvalidateAccessStatus('DELETE', 204), true);
  assert.equal(shouldInvalidateAccessStatus('POST', PLUGIN_CLEANUP_INCOMPLETE_STATUS), true); // cleanup-incomplete: drop every window
  for (const [method, status] of [['GET', 200], ['HEAD', 200], ['OPTIONS', 204], ['POST', 409], ['POST', 500], ['POST', 400]]) {
    assert.equal(shouldInvalidateAccessStatus(method, status), false, `${method} ${status}`);
  }
});

test('a setup-network row omits an action whose preview route was never mounted', (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const fx = require('../tests/helpers/plugin-network-fixture');
  const pluginHost = require('@memda/shared/plugin-host');
  const { _renderableActions } = require('../lib/api/setup-network');
  const dir = fx.makeDataDir(t, 'fixture-actions-');
  // The manifest value in package.json is required (the module export alone is not enough).
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'acc-actions', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'acc-actions', apiVersion: 1, activate(api) {
  api.http.registerRoutes({ host: 'ctm', access: 'local-only', routes: [
    { method: 'POST', path: '/invite-preview', handler() {} },
    { method: 'POST', path: '/enroll', handler() {} },
  ] });
  api.access.registerMethod({ id: 'relay', status: async () => ({ state: 'not_enrolled' }), actions: [
    { id: 'mounted', route: 'POST /enroll', previewRoute: 'POST /invite-preview', fields: [{ name: 'invite', type: 'secret' }] },
    { id: 'unmounted', route: 'POST /enroll', previewRoute: 'POST /missing-preview' },
    { id: 'plain', route: 'POST /enroll' },
  ] });
} };`);
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silentLogger, force: true });
  t.after(() => pluginHost.resetPluginHost());

  const method = pluginHost.listAccessMethods().find((m) => m.id === 'relay');
  assert.deepEqual(_renderableActions(method).map((a) => a.id), ['mounted', 'plain'],
    'an unavailable preview omits the action; it is never downgraded to the plain mutation');
});

// ---------------------------------------------------------------------------------------------
// The safe access status route.
// The auth half rides the REAL rule table + authorize() pipeline, exactly
// like the plugin-ops rows above; the payload half proves the response is the whitelisted summary and
// nothing else. (Restored after a shared-file overwrite; the module requires live here rather than in
// the header block so nothing above this section moves.)

const accessStatusApi = require('../lib/api/access-status');
const machineAccessStatus = require('../lib/machine-access-status');

test('register() puts GET /api/access/status in the route table exactly once, read-only', () => {
  accessStatusApi.register();
  const matches = listRegisteredRoutes().filter((row) => row.spec === '/api/access/status');
  assert.deepEqual(matches, [{ group: 'access-status', method: 'GET', kind: 'exact', spec: '/api/access/status' }]);
});

test('the auth row is a read for an owner/local session AND the paired peer bearer, and grants nobody a mutation', () => {
  const rule = getHttpAuthRule('GET', '/api/access/status');
  assert.ok(rule, 'a route with no rule row is refused for a non-loopback caller (403 auth_rule_missing), never opened');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false, 'the summary can never write');
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.peerControl, true, 'the hub reads it from its own probe sweep with the peer bearer');
  assert.equal(rule.loopbackOnly, undefined, 'a paired hub is never loopback');
  assert.notEqual(rule.reach, 'read', 'the row is not part of a reach plan');
  assert.equal(getHttpAuthRule('POST', '/api/access/status'), null, 'there is no write half to authorise');
});

test('anonymous is denied, a lesser token is denied, and local + peer callers are admitted', () => {
  const rule = getHttpAuthRule('GET', '/api/access/status');

  const anonymous = resolveAuthContext(
    { method: 'GET', url: '/api/access/status', headers: { host: 'hub-mac:3456' }, socket: { remoteAddress: '10.0.0.9' } },
    new URL('http://hub-mac:3456/api/access/status'),
    { config: {}, env: {}, getAuthToken: () => null, isLocalhost: isLoopbackRequest },
  );
  assert.equal(anonymous.authenticated, false);
  const denied = authorize(anonymous, rule, { enforceStepUp: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 401);
  assert.equal(denied.code, 'unauthorized');

  // A sync-only machine token is NOT the peer bearer and carries no read scope: refused, unchanged.
  const syncOnly = { authenticated: true, isLoopback: false, scopes: new Set(['sync']), stepUpFresh: false };
  const insufficient = authorize(syncOnly, rule, { enforceStepUp: true });
  assert.equal(insufficient.ok, false);
  assert.equal(insufficient.code, 'insufficient_scope');

  // The owner's own loopback session (any read-capable principal) and the paired peer bearer both read it.
  const loopback = resolveAuthContext(
    { method: 'GET', url: '/api/access/status', headers: { host: '127.0.0.1:3456' }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1:3456/api/access/status'),
    { config: {}, env: {}, getAuthToken: () => null, isLocalhost: isLoopbackRequest },
  );
  assert.equal(authorize({ ...loopback, scopes: new Set(ALL_SCOPES) }, rule, { enforceStepUp: true }).ok, true);
  assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: new Set(['read']) }, rule, { enforceStepUp: true }).ok, true);
  assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: new Set(['peer-control', 'sync']) }, rule, { enforceStepUp: true }).ok, true);
});

test('the response is the whitelisted summary — no action descriptor, no producer text, no secret', async () => {
  const producerAnswer = {
    schema: 1,
    pluginId: 'relay',
    instanceId: 'box-1',
    availability: 'available',
    enabled: true,
    enrolled: true,
    connector: 'connected',
    reason: null,
    origin: 'https://assigned.relay.example.com',
    providerOrigin: null,
    service: 'running',
    checkedAt: 1_794_009_600_000,
    certificateNotAfter: null,
    quota: null,
    // Everything below is producer text a naive `{...status}` would have shipped: the row's action
    // descriptors (with their routes), the raw status message and a tunnel secret.
    actions: [{ id: 'enroll', route: 'POST /enroll' }],
    message: 'enrolled at 2026-11-07 with tunnel secret tsh_abc',
    tunnelSecret: 'tsh_abc',
  };
  const methods = [{ pluginId: 'relay', id: 'relay', actions: producerAnswer.actions, status: async () => ({ state: 'enrolled' }), snapshot: async () => producerAnswer }];
  const sent = [];
  const headers = [];
  accessStatusApi.configure({
    getInstanceId: () => 'box-1',
    CONFIG_DIR: '/tmp/ctm-access-status-test',
    now: () => 1_794_009_600_000,
    sendJsonResponse: (res, status, payload) => sent.push({ status, payload }),
    machineAccessStatus: { collectStatus: (ctx) => machineAccessStatus.collectStatus({ ...ctx, methods }) },
  });
  try {
    // The INJECTED writer (the app's own) is the production path: the no-store header must still be on
    // the response, set before the writer is called rather than left to it.
    await accessStatusApi.handleAccessStatus({ method: 'GET' }, { setHeader: (name, value) => headers.push([name, value]), headersSent: false });
  } finally {
    accessStatusApi.configure({});
  }

  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 200);
  assert.deepEqual(headers, [['Cache-Control', 'no-store']], 'the summary is never cacheable, on either writer');
  const payload = sent[0].payload;
  assert.deepEqual(Object.keys(payload).sort(), ['checkedAt', 'instanceId', 'methods', 'revision', 'schema']);
  const [snapshot] = payload.methods;
  assert.equal(snapshot.pluginId, 'relay');
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.origin, 'https://assigned.relay.example.com');
  assert.equal(snapshot.actions, undefined);
  assert.equal(snapshot.message, undefined);
  assert.equal(snapshot.tunnelSecret, undefined);
  assert.ok(!JSON.stringify(payload).includes('tsh_abc'), 'no producer secret reaches the wire');
  assert.ok(!JSON.stringify(payload).includes('POST /enroll'), 'no action route reaches the wire');
});
