'use strict';

// @test-inputs: ../lib/server-api-model-bridge-wiring.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const bridgeApi = require('../lib/api/memda-bridge');
const { listRegisteredRoutes } = require('../lib/api-router');

// The Memda HTTP protocol root: a stable route prefix, not a repository path. Composed from here so
// no test literal spells it as a directory (the oss export re-spells this tree's layout).
const MEMDA_API = '/api/memda';

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

function baseDeps(overrides = {}) {
  return {
    handleMemdaOrphansApi: () => {},
    handleMemdaCanonicalRolloutApi: () => {},
    handleLegacyPromptPurgeMigrationApi: () => {},
    handleMemdaConversationForkApi: () => {},
    handleMemdaPromptPurgePreflightApi: () => {},
    handleMemdaPromptPurgeReadinessApi: () => {},
    handleMemdaPromptPurgeDeleteApi: () => {},
    handleObsoleteMemdaPromptDeleteApi: () => {},
    runReadPoolOp: async () => ({ ok: true }),
    dbModule: { getDbPath: () => '/tmp/task-manager.db' },
    memdaHistoryRepairMetrics: {
      setProjectionHealth: () => {},
      snapshot: () => ({ repaired: 1 }),
    },
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    errorSink: { report: () => {} },
    now: () => 123,
    getConversationMigrationControlDir: () => '/tmp/migration-control',
    runCtmDbWorkerOp: async () => ({ state: 'cutover' }),
    getMemdaHistoryMigrationRuntime: () => ({ status: () => ({ running: false }) }),
    buildConversationMigrationStatus: (journal) => ({ journalState: journal.state }),
    readConversationMigrationJournal: async () => ({ state: 'pending' }),
    memdaClient: { proxyHttp: () => {} },
    memdaPort: 3457,
    getMemdaSupervisorStatus: () => ({ running: true }),
    ...overrides,
  };
}

test('Memda bridge registration preserves specific CTM ownership before generic proxies', () => {
  bridgeApi.configure(baseDeps());
  bridgeApi.register();
  const rows = listRegisteredRoutes()
    .filter((route) => route.group === 'memda-bridge')
    .map(({ method, kind, spec }) => ({ method, kind, spec }));
  assert.deepEqual(rows, [
    { method: 'GET', kind: 'exact', spec: `${MEMDA_API}/conversations/orphans` },
    { method: 'GET', kind: 'exact', spec: `${MEMDA_API}/history-repair/metrics` },
    { method: 'GET', kind: 'exact', spec: '/api/storage/conversation-migration/status' },
    { method: '*', kind: 'exact', spec: `${MEMDA_API}/prompt-purge/legacy-migration` },
    { method: 'POST', kind: 'exact', spec: `${MEMDA_API}/prompt-purge/legacy-migration-intents` },
    { method: '*', kind: 'exact', spec: '/mcp' },
    { method: '*', kind: 'prefix', spec: `${MEMDA_API}/` },
    { method: '*', kind: 'prefix', spec: '/api/models' },
  ]);
});

test('Memda prefix dispatches CTM-owned dynamic routes before proxy fallback', () => {
  const calls = [];
  bridgeApi.configure(baseDeps({
    handleMemdaConversationForkApi: (...args) => calls.push(['fork', ...args]),
    handleObsoleteMemdaPromptDeleteApi: (...args) => calls.push(['obsolete', ...args]),
    memdaClient: { proxyHttp: (...args) => calls.push(['proxy', ...args]) },
  }));
  const req = { method: 'POST' };
  const res = responseRecorder();
  bridgeApi.handleMemdaPrefix(req, res, new URL(`http://localhost${MEMDA_API}/conversations/session%2F1/fork`));
  bridgeApi.handleMemdaPrefix(req, res, new URL(`http://localhost${MEMDA_API}/conversations/s/items/erase`));
  bridgeApi.handleMemdaPrefix({ method: 'GET' }, res, new URL(`http://localhost${MEMDA_API}/other`));
  assert.equal(calls[0][0], 'fork');
  assert.equal(calls[0][3], 'session/1');
  assert.equal(calls[1][0], 'obsolete');
  assert.equal(calls[2][0], 'proxy');
});

test('history repair metrics publish read-pool projection health and degrade to 503', async () => {
  const health = [];
  bridgeApi.configure(baseDeps({
    runReadPoolOp: async (...args) => {
      assert.deepEqual(args, [
        'readMemdaProjectionManifestHealth',
        { dbPath: '/tmp/task-manager.db', nowMs: 123 },
        /* timing-keep: expected-value literal; the assertion mirrors the production argument and no timer is armed here */
        { requestClass: 'service', timeoutMs: 5000 },
      ]);
      return { coverage: 1 };
    },
    memdaHistoryRepairMetrics: {
      setProjectionHealth: (value) => health.push(value),
      snapshot: () => ({ repaired: 2 }),
    },
  }));
  const ok = responseRecorder();
  await bridgeApi.handleHistoryRepairMetrics({}, ok);
  assert.equal(ok.status, 200);
  assert.deepEqual(health, [{ coverage: 1 }]);
  assert.deepEqual(JSON.parse(ok.body), { data: { repaired: 2 } });

  const errors = [];
  bridgeApi.configure(baseDeps({
    runReadPoolOp: async () => { const error = new Error('down'); error.code = 'POOL_DOWN'; throw error; },
    errorSink: { report: (...args) => errors.push(args) },
  }));
  const degraded = responseRecorder();
  await bridgeApi.handleHistoryRepairMetrics({}, degraded);
  assert.equal(degraded.status, 503);
  assert.deepEqual(JSON.parse(degraded.body), { error: 'projection_health_unavailable', code: 'POOL_DOWN' });
  assert.equal(errors[0][0], 'memda-projection-health-read');
});

test('conversation migration status keeps typed cutover and bounded supervisor fields', async () => {
  bridgeApi.configure(baseDeps({
    getMemdaHistoryMigrationRuntime: () => ({
      status: () => ({
        running: true,
        queued: 2,
        blocked: 3,
        inventoryRunning: true,
        lastResult: { action: 'resume', reason: 'waiting', errorCode: 'typed_error' },
        lastInventoryErrorCode: 'inventory_error',
      }),
    }),
  }));
  const res = responseRecorder();
  await bridgeApi.handleConversationMigrationStatus({}, res);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    data: {
      journalState: 'pending',
      memdaHistoryV2: {
        cutover: { state: 'cutover' },
        supervisor: {
          running: true,
          queued: 2,
          blocked: 3,
          inventoryRunning: true,
          lastAction: 'resume',
          lastReason: 'waiting',
          lastErrorCode: 'typed_error',
          lastInventoryErrorCode: 'inventory_error',
        },
      },
    },
  });
});

test('generic Memda proxy preserves port and bounded unavailable context', () => {
  const calls = [];
  bridgeApi.configure(baseDeps({
    memdaClient: { proxyHttp: (...args) => calls.push(args) },
  }));
  const req = {};
  const res = responseRecorder();
  bridgeApi.handleProxy(req, res);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], req);
  assert.equal(calls[0][1], res);
  assert.equal(calls[0][2].port, 3457);
  assert.deepEqual(calls[0][2].unavailableContext(), { running: true });
});

// A delegate-pref write through the transparent /api/models proxy tells every open page its cached
// delegate chip is stale (WS `delegate-pref-changed`); the proxied response itself is never affected.
function proxyOnce(method, pathname, status, overrides = {}) {
  const proxied = [];
  const mutations = [];
  bridgeApi.configure(baseDeps({
    memdaClient: { proxyHttp: (req, res) => proxied.push([req, res]) },
    onDelegatePrefMutation: () => mutations.push(`${method} ${pathname}`),
    ...overrides,
  }));
  const finishers = [];
  const res = { statusCode: status, on: (event, fn) => { if (event === 'finish') finishers.push(fn); } };
  bridgeApi.handleProxy({ method }, res, new URL(`http://localhost${pathname}`));
  finishers.forEach((fn) => fn());
  return { proxied, mutations };
}

test('a 2xx delegate-prefs PUT or scope DELETE notifies onDelegatePrefMutation once, after the response finishes', () => {
  const put = proxyOnce('PUT', '/api/models/delegate-prefs', 200);
  assert.equal(put.proxied.length, 1, 'still proxied');
  assert.equal(put.mutations.length, 1);
  const del = proxyOnce('DELETE', '/api/models/delegate-prefs/session%3As1', 204);
  assert.equal(del.proxied.length, 1);
  assert.equal(del.mutations.length, 1);
  // Not before the response finished.
  const early = [];
  bridgeApi.configure(baseDeps({ onDelegatePrefMutation: () => early.push(1) }));
  bridgeApi.handleProxy({ method: 'PUT' }, { statusCode: 200, on: () => {} }, new URL('http://localhost/api/models/delegate-prefs'));
  assert.equal(early.length, 0);
});

test('delegate-pref notification ignores GET, non-2xx and every other /api/models path; a throwing dep never breaks the response', () => {
  assert.equal(proxyOnce('GET', '/api/models/delegate-prefs', 200).mutations.length, 0);
  assert.equal(proxyOnce('PUT', '/api/models/delegate-prefs', 400).mutations.length, 0);
  assert.equal(proxyOnce('PUT', '/api/models/delegate-prefs', 503).mutations.length, 0);
  assert.equal(proxyOnce('DELETE', '/api/models/delegate-prefs/session%3As1', 404).mutations.length, 0);
  assert.equal(proxyOnce('DELETE', '/api/models/delegate-prefs', 200).mutations.length, 0, 'a DELETE needs a scope');
  assert.equal(proxyOnce('PUT', '/api/models/providers', 200).mutations.length, 0);
  assert.equal(proxyOnce('POST', '/api/models/delegate-prefs', 200).mutations.length, 0);
  assert.equal(proxyOnce('PUT', '/api/models/delegate-prefs/extra/segment', 200).mutations.length, 0);
  const thrown = proxyOnce('PUT', '/api/models/delegate-prefs', 200, { onDelegatePrefMutation: () => { throw new Error('boom'); } });
  assert.equal(thrown.proxied.length, 1, 'the proxy call happened and the throw was swallowed');
  const missing = proxyOnce('PUT', '/api/models/delegate-prefs', 200, { onDelegatePrefMutation: undefined });
  assert.equal(missing.proxied.length, 1);
});

// The Delegate pane's GET for a BOX-owned session is answered by the box that owns it.
// The one dispatch line lives in handleProxy, ahead of the transparent Memda proxy.
test('a GET delegate-prefs for a MIRROR id is forwarded to the box and never proxied locally', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  const original = catalog.forwardDelegatePrefsRequest;
  const forwarded = [];
  const proxied = [];
  try {
    catalog.forwardDelegatePrefsRequest = async (req, res, id) => {
      forwarded.push({ req, res, id });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"effective":{"lane":"native"}}');
      return true;
    };
    bridgeApi.configure(baseDeps({ memdaClient: { proxyHttp: (...args) => proxied.push(args) } }));
    const req = { method: 'GET' };
    const res = responseRecorder();
    const handled = await bridgeApi.handleProxy(req, res,
      new URL('http://localhost/api/models/delegate-prefs?ctm_session_id=mirror-1&agent=claude&token=HUB'));
    assert.equal(handled, undefined, 'the forward answered; the caller has nothing left to run');
    assert.equal(forwarded.length, 1, 'exactly one ownership check');
    assert.equal(forwarded[0].id, 'mirror-1', 'the id comes from the ctm_session_id query param');
    assert.deepEqual(proxied, [], 'proxyHttp is never reached for a box-owned session');
    assert.equal(res.status, 200, 'the box answer is what the caller sees');
  } finally {
    catalog.forwardDelegatePrefsRequest = original;
  }
});

test('a GET delegate-prefs for a LOCAL id takes the byte-identical proxyHttp path', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  const original = catalog.forwardDelegatePrefsRequest;
  const forwarded = [];
  const proxied = [];
  try {
    catalog.forwardDelegatePrefsRequest = async (req, res, id) => { forwarded.push(id); return false; };
    bridgeApi.configure(baseDeps({ memdaClient: { proxyHttp: (...args) => proxied.push(args) } }));
    const req = { method: 'GET' };
    const res = responseRecorder();
    await bridgeApi.handleProxy(req, res,
      new URL('http://localhost/api/models/delegate-prefs?ctm_session_id=local-1&agent=claude'));
    assert.deepEqual(forwarded, ['local-1'], 'the ownership check ran and declined');
    assert.equal(proxied.length, 1, 'a local id is proxied exactly as before');
    assert.equal(proxied[0][0], req);
    assert.equal(proxied[0][1], res);
    assert.equal(proxied[0][2].port, 3457);
    assert.deepEqual(proxied[0][2].unavailableContext(), { running: true });
  } finally {
    catalog.forwardDelegatePrefsRequest = original;
  }
});

// The two WRITES take the same ownership lookup as the GET above — a ctm_session_id that is not a MIRROR
// id leaves the request on the byte-identical proxyHttp path.
test('a PUT/DELETE delegate-prefs whose ctm_session_id is not a MIRROR takes the byte-identical proxyHttp path', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  const original = catalog.forwardDelegatePrefsRequest;
  const forwarded = [];
  const proxied = [];
  try {
    catalog.forwardDelegatePrefsRequest = async (req, res, id) => { forwarded.push(`${req.method} ${id}`); return false; };
    bridgeApi.configure(baseDeps({ memdaClient: { proxyHttp: (...args) => proxied.push(args) } }));
    const cases = [
      ['PUT', '/api/models/delegate-prefs?ctm_session_id=local-1&agent=claude'],
      ['DELETE', '/api/models/delegate-prefs/session%3As1?ctm_session_id=local-1'],
    ];
    for (const [method, path] of cases) {
      const res = responseRecorder();
      await bridgeApi.handleProxy({ method }, res, new URL(`http://localhost${path}`));
    }
    assert.deepEqual(forwarded, ['PUT local-1', 'DELETE local-1'],
      'the ownership check ran for both writes and declined');
    assert.equal(proxied.length, 2, 'a non-mirror write is proxied exactly as before');
    assert.equal(proxied[0][2].port, 3457);
    assert.deepEqual(proxied[0][2].unavailableContext(), { running: true });
  } finally {
    catalog.forwardDelegatePrefsRequest = original;
  }
});

test('server delegates the Memda bridge family with no legacy route branches', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _handleHttpRequest(req, res)');
  const end = source.indexOf('\nconst _listenerConfigs', start);
  const handler = source.slice(start, end);
  assert.doesNotMatch(handler, /memdaForkMatch|memdaPurgeIntentMatch|memdaPromptPurgeMatch|memdaDeleteMatch/);
  assert.doesNotMatch(handler, /url\.pathname === '\/api\/memda\/conversations\/orphans'/);
  assert.doesNotMatch(handler, /url\.pathname\.startsWith\('\/api\/memda\/'\)/);
  const wiringSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'server-api-model-bridge-wiring.js'), 'utf8');
  assert.match(wiringSource, /S\.memdaBridgeApi\.configure\(\{/);
  assert.match(wiringSource, /S\.memdaBridgeApi\.register\(\);/);
});

// ---------------------------------------------------------------------------------------------
// HTTP plumbing for connected accounts:
// the nine machine-owned GitHub routes must be answered by the DESTINATION
// machine, and an unknown/unreachable destination must NOT fall back to the hub's own Memda.
//
// They arrive under the generic `/api/memda/` prefix this module already proxies locally, so the
// interception is proven here at the exact seam: the routing hook runs BEFORE `handleProxy`.
// ---------------------------------------------------------------------------------------------
const proxyHook = require('../lib/remote-machine-proxy');

function githubBridgeDeps(calls) {
  return {
    memdaClient: { proxyHttp: (...args) => { calls.push(['local-proxy', ...args]); return undefined; } },
  };
}

test('a machine-routed GitHub route is proxied to the destination and never served locally', async () => {
  const calls = [];
  proxyHook.configure({
    env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'hub-tag' },
    localInstanceId: 'hub-1',
    registry: { listMachines: () => ({ machines: [], hubNetworkSuspect: false }) },
    buildPeerControlHeaders: () => ({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'hub-tag' }),
  });
  bridgeApi.configure(baseDeps(githubBridgeDeps(calls)));
  const res = responseRecorder();
  const handled = bridgeApi.handleMemdaPrefix(
    { method: 'GET', headers: {}, on: () => {}, resume: () => {}, destroy: () => {} },
    res,
    new URL(`http://localhost${MEMDA_API}/github/accounts?machine=nope`),
  );
  if (handled && typeof handled.then === 'function') await handled;
  // An unavailable destination is refused by the proxy itself — the hub's own credentials are
  // never used as a fallback for another machine's accounts.
  assert.equal(res.status, 404, 'the refusal is the proxy’s, not a hub-local answer');
  assert.equal(JSON.parse(res.body).code, 'machine_unknown');
  assert.equal(calls.filter((call) => call[0] === 'local-proxy').length, 0, 'no local proxy fallback');
  proxyHook.configure(null);
});

test('a GitHub route with no machine, or naming this instance, takes the unchanged local proxy path', async () => {
  proxyHook.configure({
    env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'hub-tag' },
    localInstanceId: 'hub-1',
    registry: { listMachines: () => ({ machines: [], hubNetworkSuspect: false }) },
    buildPeerControlHeaders: () => ({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'hub-tag' }),
  });
  const calls = [];
  bridgeApi.configure(baseDeps(githubBridgeDeps(calls)));
  const req = { method: 'GET', headers: {}, on: () => {}, resume: () => {}, destroy: () => {} };
  const local = bridgeApi.handleMemdaPrefix(req, responseRecorder(), new URL(`http://localhost${MEMDA_API}/github/accounts`));
  if (local && typeof local.then === 'function') await local;
  const self = bridgeApi.handleMemdaPrefix(req, responseRecorder(), new URL(`http://localhost${MEMDA_API}/github/accounts?machine=hub-1`));
  if (self && typeof self.then === 'function') await self;
  assert.equal(calls.filter((call) => call[0] === 'local-proxy').length, 2,
    'both an unqualified request and one naming this instance are served locally');
  proxyHook.configure(null);
});

// ---------------------------------------------------------------------------------------------
// "Session binding persistence and trusted MCP identity": the CTM composition
// root, the two session-selector routes, the measured-identities-only wiring, the
// forward-before-body rule, the permanent-delete clear and the boot orphan sweep.
//
// Everything here is FAKE: no server is booted, no real database is opened, no native CLI runs, no
// network call is made and no HOME/user path is read. The service and its routes are exercised
// through the real factories with injected doubles.
// ---------------------------------------------------------------------------------------------
const {
  configureGithubSessions,
  reconcileGithubSelections,
  clearDeletedGithubSelection,
  RECONCILE_FAILED_EVENT,
  CLEAR_FAILED_EVENT,
  FALLBACK_CODE,
} = require('../lib/github-session-wiring');

const SELECTOR_MACHINE_ID = 'MINTED-MACHINE-1';
const SELECTOR_ACCOUNT_ID = 'abcdef01-2345-4678-9abc-def012345678';
const SELECTOR_OTHER_ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const RUNTIME_TOKEN = 'runtime-bearer-token';
// Synthetic hostile provider code, assembled from pieces so no credential-shaped literal is
// spelled contiguously in source; the runtime value is unchanged.
const HOSTILE_LOWER_SNAKE_CODE = ['sk', '_live_', 'abcdef123456'].join('');

/** A response double that records the no-store header the API writer sets before its payload. */
function selectorResponse() {
  return {
    status: 0,
    headers: null,
    body: '',
    headersSent: false,
    setHeader(name, value) { this.headers = { ...(this.headers || {}), [name]: value }; return this; },
    writeHead(status, headers) {
      this.status = status;
      this.headers = { ...(this.headers || {}), ...(headers || {}) };
      return this;
    },
    end(body) { this.body = String(body || ''); this.headersSent = true; return this; },
    json() { try { return JSON.parse(this.body); } catch { return null; } },
  };
}

/**
 * The DI harness: a fake DB owner (settings Map + canonical-row reader), a fake live-session Map, the
 * fake minted identity and the trusted role. Nothing here touches disk, the network or a child.
 */
function selectorHarness(overrides = {}) {
  const settings = new Map();
  const writes = [];
  const dbModule = {
    getSetting(key, fallback = null) { return settings.has(key) ? settings.get(key) : fallback; },
    async setSetting(key, value) {
      writes.push([key, value]);
      if (value === null) settings.delete(key); else settings.set(key, value);
    },
    getSettingsByPrefix(prefix) {
      return [...settings.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }));
    },
    getCtmSessionOwnerRow(id) {
      return id === 'CTM-1' ? { exists: true, titleOnlyStub: false, currentOwner: SELECTOR_MACHINE_ID } : null;
    },
    getWorkerSession() { return null; },
  };
  const sessions = new Map([['CTM-1', { agentRole: 'lead', cwd: '/tmp/example-project' }]]);
  const deps = {
    dbModule,
    getSession: (id) => sessions.get(id) || null,
    getMachineId: () => SELECTOR_MACHINE_ID,
    instanceRole: 'primary',
    env: {},
    runtimeEnv: { CTM_TOKEN: RUNTIME_TOKEN },
    resolveParentCtmSessionId: (d, raw) => ({ parent_ctm_session_id: raw === 'thread-1' ? 'CTM-1' : '' }),
    readWorld: async ({ machineId }) => ({
      version: 1,
      revision: 7,
      ownerMachineId: machineId,
      accounts: [{
        accountId: SELECTOR_ACCOUNT_ID,
        provider: 'github',
        host: 'github.com',
        githubUserId: '12345',
        login: 'example-user',
        enabled: true,
        machineId,
      }],
      bindings: { machine: null, projects: {} },
    }),
    getOrigin: async () => null,
    // The one body reader the route uses; a test overrides it with a spy when the
    // forward-before-read rule is what is being measured.
    readJsonRequestBody: async () => ({ accountId: SELECTOR_ACCOUNT_ID, expectedRevision: 7 }),
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    ...overrides,
  };
  return { settings, writes, dbModule, sessions, deps };
}

const SELECTOR_GET_URL = 'http://localhost/api/sessions/github-account?agent_session_id=thread-1';
const SELECTOR_POST_URL = 'http://localhost/api/sessions/CTM-1/github-account';

test('configureGithubSessions composes ONE service with the measured identity and the existing resolver', async () => {
  const h = selectorHarness();
  const wiring = configureGithubSessions(h.deps);
  // ONE service, and it is the launch path's service: the boot composition root stores exactly this
  // object as S.githubSessionService (init/14.js), and init/10.js hands the same object to the
  // prepared-create path through its lazy getter.
  assert.equal(typeof wiring.service, 'object');
  assert.equal(typeof wiring.service.readLaunchInputs, 'function');
  assert.equal(typeof wiring.service.resolveBinding, 'function');
  assert.equal(typeof wiring.api, 'object');
  // …and the identity it uses is the INJECTED minted id, never a hostname and never an env fallback.
  const inputs = await wiring.service.readLaunchInputs({ sessionId: 'CTM-1' });
  assert.equal(inputs.machineId, SELECTOR_MACHINE_ID);
  assert.equal(inputs.ownerMachineId, SELECTOR_MACHINE_ID);
  assert.equal(inputs.enabled, true);
  // ONE instance, one store: a selector written through this service is the one the service reads
  // back, so an init/14 composition cannot hand the launch path and the routes different objects.
  await wiring.service.setSessionAccount({ sessionId: 'CTM-1', accountId: SELECTOR_ACCOUNT_ID, expectedRevision: 7 });
  assert.deepEqual(await wiring.service.resolveBinding({ agentSessionId: 'thread-1' }), {
    ctmSessionId: 'CTM-1',
    machineId: SELECTOR_MACHINE_ID,
    accountId: SELECTOR_ACCOUNT_ID,
    source: 'session',
    revision: 7,
  });

  // A HOST with no minted identity is the service's own fixed unavailability -- never a fallback.
  const unidentified = configureGithubSessions({ ...h.deps, getMachineId: () => '' });
  await assert.rejects(
    () => unidentified.service.readLaunchInputs({ sessionId: 'CTM-1' }),
    (error) => error.code === 'context_unavailable',
  );
  // A dev/test/unknown role is skipped entirely (no metadata read, no installer) and a worker is
  // never the machine owner.
  const sandboxed = configureGithubSessions({ ...h.deps, instanceRole: 'dev' });
  assert.equal(await sandboxed.service.readLaunchInputs({ sessionId: 'CTM-1' }), null);
  const worker = configureGithubSessions(h.deps);
  assert.equal(await worker.service.readLaunchInputs({ sessionId: 'CTM-1', agentRole: 'worker' }), null);

  // A factory with NO dependencies is inert and never claims success. It still RETURNS a service
  // (the service factory is total), so the sweep really is attempted and then fails with the fixed
  // unavailability — `attempted: true` with `ok: false` is the honest pairing: the pass ran, and it
  // could not complete. Reading it as `attempted: false` would claim nothing was swept.
  const bare = configureGithubSessions({});
  assert.deepEqual(await bare.reconcileAtBoot(), {
    attempted: true, ok: false, scanned: 0, cleared: 0, retained: 0, code: FALLBACK_CODE,
  });
});

test('the selector routes are registered in their own group, in the live registry', async () => {
  const h = selectorHarness();
  const wiring = configureGithubSessions(h.deps);
  // Register exactly once per process: the router is a singleton and a duplicate exact registration
  // throws. A sibling file may already have registered this group, which is the same end state.
  if (!listRegisteredRoutes().some((route) => route.group === 'github-account-sessions')) {
    wiring.register();
  }
  const rows = listRegisteredRoutes()
    .filter((route) => route.group === 'github-account-sessions')
    .map(({ method, kind, spec }) => ({ method, kind, spec }));
  assert.deepEqual(rows, [
    { method: 'GET', kind: 'exact', spec: '/api/sessions/github-account' },
    // The route spec is the API module's own pattern, capture group included: the router hands the
    // captured session id to the handler as params['1'], which is how a percent-encoded/odd segment
    // stays one segment. Spelling it without the group would be a different (wider) route.
    { method: 'POST', kind: 'regex', spec: '^\\/api\\/sessions\\/([^/]+)\\/github-account$' },
  ]);
});

test('GET /api/sessions/github-account requires the runtime bearer even on loopback and returns five public fields', async () => {
  const h = selectorHarness();
  const wiring = configureGithubSessions(h.deps);
  const url = new URL(SELECTOR_GET_URL);

  // 1. No bearer at all.
  const anonymous = selectorResponse();
  assert.equal(await wiring.api.handleGet({ method: 'GET', headers: {} }, anonymous, url), true);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json().error.code, 'caller_unauthenticated');

  // 2. An installation with NO runtime token: an empty expected token never authenticates.
  const tokenless = configureGithubSessions({ ...h.deps, runtimeEnv: {} });
  const noToken = selectorResponse();
  await tokenless.api.handleGet({ method: 'GET', headers: { authorization: 'Bearer ' } }, noToken, url);
  assert.equal(noToken.status, 401, 'an empty token is never accepted');
  assert.equal(noToken.json().error.code, 'caller_unauthenticated');

  // 3. A wrong bearer.
  const wrong = selectorResponse();
  await wiring.api.handleGet({ method: 'GET', headers: { authorization: 'Bearer nope' } }, wrong, url);
  assert.equal(wrong.status, 401);

  // 4. The real thing: exactly the five public fields, and never cacheable.
  const ok = selectorResponse();
  assert.equal(await wiring.api.handleGet(
    { method: 'GET', headers: { authorization: `Bearer ${RUNTIME_TOKEN}` } }, ok, url,
  ), true);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['Cache-Control'], 'no-store');
  const body = ok.json();
  assert.deepEqual(Object.keys(body).sort(), ['accountId', 'ctmSessionId', 'machineId', 'revision', 'source']);
  assert.equal(body.ctmSessionId, 'CTM-1');
  assert.equal(body.machineId, SELECTOR_MACHINE_ID);
  assert.equal(body.accountId, SELECTOR_ACCOUNT_ID);
  assert.equal(body.source, 'sole');
  assert.equal(body.revision, 7);

  // 5. An unknown identity is `account_required` -- never another session and never the default.
  const unknown = selectorResponse();
  await wiring.api.handleGet(
    { method: 'GET', headers: { authorization: `Bearer ${RUNTIME_TOKEN}` } },
    unknown,
    new URL('http://localhost/api/sessions/github-account?agent_session_id=thread-elsewhere'),
  );
  assert.equal(unknown.status, 409);
  assert.equal(unknown.json().error.code, 'account_required');

  // 6. A malformed query is refused before any service call.
  const malformed = selectorResponse();
  await wiring.api.handleGet(
    { method: 'GET', headers: { authorization: `Bearer ${RUNTIME_TOKEN}` } },
    malformed,
    new URL('http://localhost/api/sessions/github-account'),
  );
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json().error.code, 'invalid_argument');

  // 7. A blocked host role is the fixed unavailability, even for a valid caller.
  const blocked = configureGithubSessions({ ...h.deps, instanceRole: 'dev' });
  const blockedRes = selectorResponse();
  await blocked.api.handleGet(
    { method: 'GET', headers: { authorization: `Bearer ${RUNTIME_TOKEN}` } }, blockedRes, url,
  );
  assert.equal(blockedRes.status, 503);
  assert.equal(blockedRes.json().error.code, 'context_unavailable');
});

test('POST /api/sessions/:id/github-account forwards BEFORE the body read, and a forwarded request never writes locally', async () => {
  const h = selectorHarness();
  let bodyReads = 0;
  let forwarded = null;
  const wiring = configureGithubSessions({
    ...h.deps,
    readJsonRequestBody: async () => { bodyReads += 1; return { accountId: SELECTOR_ACCOUNT_ID, expectedRevision: 7 }; },
    forwardSession: async (req, res, url, sessionId) => {
      forwarded = sessionId;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'machine_unreachable' }));
      return true;
    },
  });
  const res = selectorResponse();
  assert.equal(await wiring.api.handlePost(
    { method: 'POST', headers: {} }, res, new URL(SELECTOR_POST_URL), { 1: 'CTM-1' },
  ), true);
  assert.equal(forwarded, 'CTM-1', 'the forwarder is handed the decoded path segment');
  assert.equal(bodyReads, 0, 'the request body is NEVER read before the forwarder answers');
  assert.equal(res.status, 503, 'the box-down refusal is what the caller sees');
  assert.equal(res.json().code, 'machine_unreachable');
  // The hub-down / peer-credential-missing path is the same shape: NOTHING is written on this hub,
  // so a session that lives on another machine never gets a hub-local selector.
  assert.deepEqual(h.writes, []);
  assert.equal(h.settings.size, 0, 'no hub-local selector is invented for a box-owned session');
  // The same is true for a route the forwarder declines: the local write goes through the service.
  let declined = false;
  const local = configureGithubSessions({
    ...h.deps,
    readJsonRequestBody: async () => ({ accountId: SELECTOR_ACCOUNT_ID, expectedRevision: 7 }),
    forwardSession: async () => { declined = true; return false; },
  });
  const localRes = selectorResponse();
  await local.api.handlePost({ method: 'POST', headers: {} }, localRes, new URL(SELECTOR_POST_URL), { 1: 'CTM-1' });
  assert.equal(declined, true, 'a local/unclaimed id reaches the local path');
  assert.equal(localRes.status, 200);
  assert.equal(localRes.json().appliesOn, 'next_spawn');
  assert.deepEqual(h.writes.map(([key]) => key), ['github_account_session:CTM-1']);
  assert.deepEqual(h.settings.get('github_account_session:CTM-1'), {
    version: 1, machineId: SELECTOR_MACHINE_ID, accountId: SELECTOR_ACCOUNT_ID,
  });
});

test('the POST body is exactly {accountId, expectedRevision} — no machine, root, env or credential selector is accepted', async () => {
  const h = selectorHarness();
  const cases = [
    { accountId: SELECTOR_ACCOUNT_ID, expectedRevision: 7, machine: 'other-box' },
    { accountId: SELECTOR_ACCOUNT_ID, expectedRevision: 7, githubInstallRoot: '/opt/memda' },
    { accountId: SELECTOR_ACCOUNT_ID, expectedRevision: 7, env: { GH_TOKEN: 'x' } },
    { accountId: SELECTOR_ACCOUNT_ID, expectedRevision: 7, login: 'example-user' },
    { accountId: 'example-user', expectedRevision: 7 },
    { accountId: SELECTOR_ACCOUNT_ID, expectedRevision: -1 },
    { accountId: SELECTOR_ACCOUNT_ID },
  ];
  for (const body of cases) {
    const wiring = configureGithubSessions({
      ...h.deps,
      readJsonRequestBody: async () => body,
      forwardSession: async () => false,
    });
    const res = selectorResponse();
    await wiring.api.handlePost({ method: 'POST', headers: {} }, res, new URL(SELECTOR_POST_URL), { 1: 'CTM-1' });
    assert.equal(res.status, 400, `refused: ${JSON.stringify(body)}`);
    assert.equal(res.json().error.code, 'invalid_argument');
  }
  assert.deepEqual(h.writes, [], 'a rejected body never writes a selector');
});

test('clearDeletedGithubSelection clears through the service AFTER the caller deleted the row, and never throws', async () => {
  // The helper holds NO database handle: it can only clear, so it can never run before the canonical
  // delete, and a failing clear cannot be reported as a failed delete.
  const order = [];
  const reported = [];
  let releaseClear;
  const gate = new Promise((resolve) => { releaseClear = resolve; });
  const service = {
    async clearSessionSelection(id) {
      order.push(`clear:${id}`);
      await gate;
      order.push(`cleared:${id}`);
      return { ctmSessionId: id, cleared: true };
    },
  };
  order.push('db-delete-resolved');
  const pending = clearDeletedGithubSelection(service, 'CTM-1', { report: (event, detail) => reported.push([event, detail]) });
  // The helper is still awaiting the service's clear: its result cannot resolve before the clear does.
  await Promise.resolve();
  assert.deepEqual(order, ['db-delete-resolved', 'clear:CTM-1'], 'the helper awaits the clear');
  releaseClear();
  assert.deepEqual(await pending, { cleared: true });
  assert.deepEqual(order, ['db-delete-resolved', 'clear:CTM-1', 'cleared:CTM-1'],
    'the clear is awaited, in that order, and never runs before the delete it follows');
  assert.deepEqual(reported, []);

  // A clear failure is a BOUNDED diagnostic plus cleared:false — never a throw, and never a claim
  // that the DB delete failed.
  const structured = {
    async clearSessionSelection() {
      const error = new Error('provider text that must never be echoed');
      error.code = 'github_config_conflict';
      throw error;
    },
  };
  const failedReport = [];
  assert.deepEqual(
    await clearDeletedGithubSelection(structured, 'CTM-1', { report: (event, detail) => failedReport.push([event, detail]) }),
    { cleared: false, code: 'github_config_conflict' },
  );
  assert.deepEqual(failedReport, [[CLEAR_FAILED_EVENT, { code: 'github_config_conflict' }]],
    'the diagnostic carries a fixed event and a bounded code only');

  const raw = { async clearSessionSelection() { throw new Error('raw'); } };
  assert.deepEqual(await clearDeletedGithubSelection(raw, 'CTM-1', {}), { cleared: false, code: FALLBACK_CODE });
  // Missing service / missing id are explicit refusals, not silent successes.
  assert.deepEqual(await clearDeletedGithubSelection(null, 'CTM-1', {}), { cleared: false, code: FALLBACK_CODE });
  assert.deepEqual(await clearDeletedGithubSelection(service, '', {}), { cleared: false, code: 'invalid_argument' });

  // A caller-supplied `code` is NOT made fixed by looking like an identifier: only the feature's own
  // FIXED codes may cross. The synthetic value built from pieces above satisfies a lower_snake shape
  // and must still be reported as the fixed unavailability.
  const hostile = {
    async clearSessionSelection() {
      const error = new Error('raw provider text that must never be echoed');
      error.code = HOSTILE_LOWER_SNAKE_CODE;
      throw error;
    },
  };
  const hostileReport = [];
  assert.deepEqual(
    await clearDeletedGithubSelection(hostile, 'CTM-1', { report: (event, detail) => hostileReport.push([event, detail]) }),
    { cleared: false, code: FALLBACK_CODE },
  );
  assert.deepEqual(hostileReport, [[CLEAR_FAILED_EVENT, { code: FALLBACK_CODE }]],
    'the hostile code is replaced by the fixed fallback, never echoed');
  const notOurs = { async clearSessionSelection() { const error = new Error('x'); error.code = 'success'; throw error; } };
  assert.deepEqual(await clearDeletedGithubSelection(notOurs, 'CTM-1', {}), { cleared: false, code: FALLBACK_CODE });
  const nonObject = { async clearSessionSelection() { throw 'a thrown string'; } };
  assert.deepEqual(await clearDeletedGithubSelection(nonObject, 'CTM-1', {}), { cleared: false, code: FALLBACK_CODE });

  // A THROWING injected sink cannot break the never-throw contract: the explicit result still returns.
  const throwingSink = () => { throw new Error('sink exploded'); };
  assert.deepEqual(await clearDeletedGithubSelection(structured, 'CTM-1', { report: throwingSink }),
    { cleared: false, code: 'github_config_conflict' });
  assert.deepEqual(await clearDeletedGithubSelection(raw, 'CTM-1', { report: throwingSink }),
    { cleared: false, code: FALLBACK_CODE });
  // …and a sink that throws cannot turn a successful clear into a failure either.
  assert.deepEqual(await clearDeletedGithubSelection(service, 'CTM-2', { report: throwingSink }), { cleared: true });
});

// The sequencing is asserted by RUNNING the real exported
// permanent-delete handler (`server/parts/23-load-messages.js`'s `apiDeleteSession`) against stubbed
// server state and a real service double — not by scanning its source text. Requiring a split server
// part standalone in-process is the pattern tests/sessions-poke-fanout.test.js already uses.
const deletionPath = require('../server/parts/23-load-messages');
const cleanEmptyPath = require('../server/parts/24-session-search');
const serverState = require('../server/state');
const DELETED_SESSION_ID = '11111111-2222-4333-8444-555555555555';

/** Every server-state slot these two call paths touch, snapshotted and restored by the stubbing seam. */
const RESTORED_STATE_KEYS = Object.freeze([
  'dbModule', 'rowCursorRegistry', 'agentSessionKernel', 'sessionDiagnostics', '_scrollbackStore',
  'headlessWorker', 'githubSessionService', '_mainTranscriptReads', 'loadTrashIndex', 'isTrueGhost',
  'sessions', 'getAllSessionFilesAsyncOnMain', 'isPrimaryInstance', 'selectSafelyEmptyFiles',
  'sessionTranscriptTrash',
  // `apiDeleteSession` ends with `scheduleRecent._invalidateRecentSessionsCache()`, whose rebuild
  // scheduler reads this breaker before doing anything else. Stubbing it OPEN (isOpen => true) makes
  // that call a no-op, so the test measures the delete/clear sequence instead of kicking off an
  // unrelated off-thread session-list rebuild against a stubbed DB.
  '_recentReadPoolBreaker',
  // `_invalidateRecentSessionsCache()` stamps this to 0 before scheduling; restored so the stubbed
  // run leaves no trace on the shared server-state object for the next test in the process.
  '_recentSessionsCacheTime',
]);

/** Install exactly these server-state doubles and hand back the restore function. */
function stubServerState(overrides) {
  const saved = new Map();
  for (const key of RESTORED_STATE_KEYS) saved.set(key, serverState[key]);
  for (const [key, value] of Object.entries(overrides)) serverState[key] = value;
  return () => { for (const [key, value] of saved) serverState[key] = value; };
}

/** The base doubles both permanent-delete paths read outside their own test-specific stubs. */
function deletionStub(dbOverrides = {}) {
  return {
    rowCursorRegistry: { resolveSources: () => null },
    agentSessionKernel: { forgetSession: () => {} },
    sessionDiagnostics: { clear: () => {} },
    _scrollbackStore: { remove: () => {} },
    headlessWorker: { postMessage: () => {} },
    _recentReadPoolBreaker: { isOpen: () => true },
    dbModule: {
      resolveSession: () => null,
      getAgentSessions: () => [],
      ...dbOverrides,
    },
  };
}

test('the real permanent-delete handler clears the selector AFTER a successful delete and never on failure', async () => {
  const order = [];
  const service = {
    async clearSessionSelection(id) {
      order.push(`clear:${id}`);
      return { ctmSessionId: id, cleared: true };
    },
  };
  // Success: the delete resolves, so the clear runs -- after it, exactly once.
  let restore = stubServerState({
    ...deletionStub({ async deleteCtmSession(id) { order.push(`delete:${id}`); return []; } }),
    githubSessionService: service,
  });
  try {
    const res = selectorResponse();
    await deletionPath.apiDeleteSession({}, res, new URL(`http://localhost/api/sessions?id=${DELETED_SESSION_ID}`));
    assert.deepEqual(order, [`delete:${DELETED_SESSION_ID}`, `clear:${DELETED_SESSION_ID}`],
      'the canonical row is deleted first and the selector cleared after it');
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
  } finally {
    restore();
  }

  // Failure: a rejected delete answers 500 with its own message and clears NOTHING.
  order.length = 0;
  restore = stubServerState({
    ...deletionStub({ async deleteCtmSession() { order.push('delete:failed'); throw new Error('db owner down'); } }),
    githubSessionService: service,
  });
  try {
    const res = selectorResponse();
    await deletionPath.apiDeleteSession({}, res, new URL(`http://localhost/api/sessions?id=${DELETED_SESSION_ID}`));
    assert.deepEqual(order, ['delete:failed'], 'a failed delete never reaches the clear');
    assert.equal(res.status, 500);
    assert.match(res.json().error, /Failed to delete session from database/);
  } finally {
    restore();
  }
});

test('the clean-empty permanent deletion clears the selector through the same never-throw helper', async () => {
  const order = [];
  const service = {
    async clearSessionSelection(id) { order.push(`clear:${id}`); return { ctmSessionId: id, cleared: true }; },
  };
  const ghostRow = { id: DELETED_SESSION_ID, jsonl_path: '' };
  const recentSession = require('../server/parts/16-recent-session');
  const scheduleRecent = require('../server/parts/17-schedule-recent');
  const ghostPath = `ghost-${DELETED_SESSION_ID}`;
  const savedRecent = {
    paths: recentSession._recentTranscriptPathsForRows,
    fromRow: recentSession._recentSessionFromDbRow,
    buildLookup: recentSession.buildSessionRowLookup,
    readCatalog: scheduleRecent._readSessionCatalogOffThread,
    safeRoots: deletionPath._safeSessionArtifactRootPaths,
  };
  const restore = stubServerState({
    ...deletionStub({
      async deleteCtmSession(id) { order.push(`delete:${id}`); return []; },
      getDb: () => ({}),
      dbFor: () => ({}),
    }),
    githubSessionService: service,
    _mainTranscriptReads: { statPaths: async () => new Map([[ghostPath, { state: 'ok', exists: false }]]) },
    loadTrashIndex: () => ({ entries: {} }),
    isTrueGhost: () => ({ ghost: true }),
    sessions: new Map(),
    getAllSessionFilesAsyncOnMain: async () => [],
    isPrimaryInstance: () => false,
    selectSafelyEmptyFiles: () => [],
    sessionTranscriptTrash: { trashSessionArtifacts: async () => ({ trashed: 0, kept: 0 }) },
  });
  try {
    recentSession._recentTranscriptPathsForRows = () => [ghostPath];
    recentSession._recentSessionFromDbRow = () => ({ isEmpty: true });
    recentSession.buildSessionRowLookup = async () => ({});
    scheduleRecent._readSessionCatalogOffThread = async () => ({ rows: [ghostRow], providerChildMappings: {} });
    deletionPath._safeSessionArtifactRootPaths = () => [];
    const res = selectorResponse();
    await cleanEmptyPath.apiCleanEmptySessions({}, res);
    assert.deepEqual(order, [`delete:${DELETED_SESSION_ID}`, `clear:${DELETED_SESSION_ID}`],
      'the bulk clean-empty path deletes first and clears the selector through the same helper');
    assert.equal(res.status, 200);
    assert.equal(res.json().cleaned, 1);
  } finally {
    recentSession._recentTranscriptPathsForRows = savedRecent.paths;
    recentSession._recentSessionFromDbRow = savedRecent.fromRow;
    recentSession.buildSessionRowLookup = savedRecent.buildLookup;
    scheduleRecent._readSessionCatalogOffThread = savedRecent.readCatalog;
    deletionPath._safeSessionArtifactRootPaths = savedRecent.safeRoots;
    restore();
  }
});

test('the boot orphan sweep clears only orphaned selector settings and reports a bounded, visible failure', async () => {
  const h = selectorHarness();
  const wiring = configureGithubSessions(h.deps);
  // One live canonical row (CTM-1) and two orphans: the sweep keeps the first and clears the rest.
  await h.dbModule.setSetting('github_account_session:CTM-1', { version: 1, machineId: SELECTOR_MACHINE_ID, accountId: SELECTOR_ACCOUNT_ID });
  await h.dbModule.setSetting('github_account_session:GONE-1', { version: 1, machineId: SELECTOR_MACHINE_ID, accountId: SELECTOR_ACCOUNT_ID });
  await h.dbModule.setSetting('github_account_session:GONE-2', { version: 1, machineId: SELECTOR_MACHINE_ID, accountId: SELECTOR_OTHER_ACCOUNT_ID });
  await h.dbModule.setSetting('unrelated_setting', { keep: true });
  h.writes.length = 0;
  const sweep = await wiring.reconcileAtBoot();
  assert.deepEqual(sweep, { attempted: true, ok: true, scanned: 3, cleared: 2, retained: 1 });
  assert.deepEqual(h.writes.map(([key]) => key).sort(), [
    'github_account_session:GONE-1', 'github_account_session:GONE-2',
  ], 'metadata-selector writes ONLY: nothing outside the selector prefix is touched');
  assert.equal(h.settings.has('github_account_session:CTM-1'), true, 'a closed/restorable row keeps its selector');
  assert.deepEqual(h.settings.get('unrelated_setting'), { keep: true });

  // A failing sweep is VISIBLE: ok:false plus one bounded diagnostic, never a silent success.
  const reported = [];
  const broken = reconcileGithubSelections({
    service: { async reconcileOrphanedSelections() { throw new Error('db owner gone'); } },
    report: (event, detail) => reported.push([event, detail]),
  });
  assert.deepEqual(await broken, { attempted: true, ok: false, scanned: 0, cleared: 0, retained: 0, code: FALLBACK_CODE });
  assert.deepEqual(reported, [[RECONCILE_FAILED_EVENT, { code: FALLBACK_CODE }]]);

  // A hostile `code` and a THROWING sink are both contained: the sweep still returns its explicit
  // failure result instead of throwing, and no caller-supplied string is echoed.
  assert.deepEqual(
    await reconcileGithubSelections({
      service: {
        async reconcileOrphanedSelections() {
          const error = new Error('raw');
          error.code = HOSTILE_LOWER_SNAKE_CODE;
          throw error;
        },
      },
      report: () => { throw new Error('sink exploded'); },
    }),
    { attempted: true, ok: false, scanned: 0, cleared: 0, retained: 0, code: FALLBACK_CODE },
  );

  // No service at all: an explicit refusal, not "everything was fine".
  assert.deepEqual(await reconcileGithubSelections({ service: null }), {
    attempted: false, ok: false, scanned: 0, cleared: 0, retained: 0, code: FALLBACK_CODE,
  });
});
