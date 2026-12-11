'use strict';

// unit coverage for lib/session-create/delegate-worker.js -- createWorkerSession()'s
// validation, readiness, token lifecycle, and DB marking, with every collaborator injected
// so the test never touches a real proxy/DB/network beyond a closed-port readiness probe.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const http = require('node:http');
const delegateWorker = require('../lib/session-create/delegate-worker');
const deploymentFacts = require('@memda/shared/coding-model-deployment');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
// the probe door mounts by default, so a worker launch carries the ctm-probe entry too;
// build its expected shape from the same helper the launch builder uses (lib/lane-probe/mount.js).
const { buildProbeMount, probeClaudeServerEntry } = require('../lib/lane-probe/mount');
const { TOKENS_DIR_REL } = require('../lib/lane-probe/tokens');
const { getDataDir } = require('../lib/data-dir');
// Lifecycle: createWorkerSession now calls admission.admit on every launch.
// This file reuses aliases like 'test-route' across many tests -- without a reset, an
// earlier test's recorded throttle/hold would refuse a later test's launch, which has
// nothing to do with what THAT test is actually exercising.
const workerAdmission = require('../lib/worker-admission');

// Caller door: checkCallerAuthority runs FIRST in createWorkerSession, so every launch below
// delegates from this LIVE lead session id -- never callerless. The refusal side of the
// door (no_caller / unknown / lead_not_live / row_unreadable) is unit-tested in
// tests/delegate-worker-parent-resolution.test.js.
const LEAD = 'lead-ctm-id';

// a routed Codex worker's catalog
// limits come from the route's deployment profile now, so a codex-servable fixture route MUST
// carry a matching `model_deployments` row (routeId === providerId === alias, wireModelId ===
// model) or the create path fails closed with `model_context_unknown` BEFORE any spawn. The hash
// is computed from the shared helper (lib/model-proxy/routes.js:98-103 requires
// metadata_revision === modelDeploymentsHash(model_deployments)), never a literal digest.
const CODEX_ROUTE_ID = 'test-route-codex';
const CODEX_WIRE_MODEL = 'm';
const CODEX_DEPLOYMENT = {
  version: 1, providerId: CODEX_ROUTE_ID, routeId: CODEX_ROUTE_ID, wireModelId: CODEX_WIRE_MODEL,
  identityId: CODEX_WIRE_MODEL, factsRevision: 'd'.repeat(64), protocol: 'openai-chat',
  contextTokens: 272000, inputTokens: null, maxOutputTokens: null, limitsSource: 'deployment-override',
  sourceKey: 'fixture-test-route-codex', observedAt: '2026-10-14T00:00:00.000Z',
  inputModalities: ['text'], toolCalling: null, reasoningLevels: ['low', 'medium'],
};
const CODEX_ROUTE_ROW = {
  id: CODEX_ROUTE_ID, enabled: true, base_url: 'http://127.0.0.1:1/v1', routable: true,
  upstream_apis: ['openai-chat'], model_deployments: [CODEX_DEPLOYMENT],
  metadata_revision: deploymentFacts.modelDeploymentsHash([CODEX_DEPLOYMENT]),
};

test.beforeEach(() => {
  workerAdmission._reset();
});

function makeTmpProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-'));
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, '# brief\n\n## Files owned\n\n- `src/example.js`\n');
  return { dir, briefPath };
}

// A trivial always-200 stub so the upstream readiness probe (GET <base_url>/models)
// has something real to reach for the "happy path" tests below; upstream_unready has its
// own dedicated closed-port test.
let _reachableServer = null;
let _reachablePort = 0;
test.before(async () => {
  _reachableServer = http.createServer((req, res) => { res.writeHead(200); res.end('{}'); });
  await new Promise((resolve) => _reachableServer.listen(0, '127.0.0.1', resolve));
  _reachablePort = _reachableServer.address().port;
});
test.after(() => new Promise((resolve) => _reachableServer.close(resolve)));

function makeFakeDeps(overrides = {}) {
  const createdSessions = new Map();
  // The identity marker lives in worker_sessions now, not agent_sessions -- this
  // fake mirrors the real wiring: createSession's msg carries `workerRow` (same as
  // lib/session-create/provider-process.js forwards it into db.js's atomic
  // createSessionWithStartupTask write), and dbModule.getWorkerSession reads back whatever
  // createSession "persisted" -- the real-DB equivalent (FK ON, no fake) lives in
  // tests-integration/delegate-worker-identity-real-db.test.js.
  const workerSessionsByCtmId = new Map();
  const revoked = [];
  const extended = [];
  const callOrder = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-data-'));
  const deps = {
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    findProjectConfig: () => null,
    listProviders: async () => [
      { id: 'test-route', enabled: true, base_url: `http://127.0.0.1:${_reachablePort}`, routable: true, upstream_apis: ['openai-chat'] },
      { id: 'disabled-route', enabled: false, base_url: `http://127.0.0.1:${_reachablePort}`, routable: true, upstream_apis: ['openai-chat'] },
      // a codex-servable route for the ~/.codex symlink-check tests below --
      // those tests exercise the Codex sandbox-home pre-check (lib/codex-sandbox-home.js), not routing, but agent:'codex' can no
      // longer resolve to the built-in anthropic-oauth alias (anthropic-messages only).
      // the row carries a deployment profile (CODEX_ROUTE_ROW) so the codex catalog write
      // resolves a real window instead of failing closed with model_context_unknown.
      CODEX_ROUTE_ROW,
    ],
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => { callOrder.push('start'); return { ok: true, running: true }; },
      waitForHealth: async () => true,
      pushRoutesNow: async () => { callOrder.push('pushRoutesNow'); },
      // the reachability probe now runs inside the proxy (the proxy is the
      // only process holding a route's caPem), fetched over the admin channel -- always
      // reachable by default; the dedicated upstream_unready test below overrides this.
      probeRoute: async () => { callOrder.push('probeRoute'); return { reachable: true, status: 200, ms: 1 }; },
      mintWorkerToken: async () => { callOrder.push('mintWorkerToken'); return 'ctmw_' + 'a'.repeat(32); },
      revokeWorkerToken: async (token) => { revoked.push(token); },
      extendWorkerToken: async () => {},
    },
    createSession: async (msg) => {
      const session = { id: msg.id, agentRole: '', lastActivity: Date.now(), _startupPersistence: Promise.resolve(true) };
      createdSessions.set(msg.id, session);
      deps._lastCreateMsg = msg;
      if (msg.workerRow) {
        workerSessionsByCtmId.set(msg.id, { ...msg.workerRow });
      }
      return session;
    },
    getSession: (id) => (id === LEAD ? { id: LEAD, cwd: createdSessions.has(LEAD) ? createdSessions.get(LEAD).cwd : undefined } : createdSessions.get(id) || null),
    dbModule: {
      getAgentSessionByCtmId: () => null,
      getWorkerSession: (id) => workerSessionsByCtmId.get(id) || null,
    },
    _createdSessions: createdSessions,
    _workerSessionsByCtmId: workerSessionsByCtmId,
    _revoked: revoked,
    _extended: extended,
    _callOrder: callOrder,
    ...overrides,
  };
  return deps;
}

test('createWorkerSession: brief_missing when brief_path does not exist', async () => {
  const { dir } = makeTmpProject();
  delegateWorker.configure(makeFakeDeps());
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath: path.join(dir, 'nope.md'), cwd: dir, parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'brief_missing'); assert.equal(err.status, 400); return true; },
  );
});

test('createWorkerSession: brief_path_outside_cwd when brief resolves outside cwd', async () => {
  const { dir, briefPath } = makeTmpProject();
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-other-'));
  delegateWorker.configure(makeFakeDeps());
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: otherDir, parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'brief_path_outside_cwd'); assert.equal(err.status, 400); return true; },
  );
});

test('createWorkerSession: cwd_invalid when cwd does not exist', async () => {
  const { briefPath } = makeTmpProject();
  delegateWorker.configure(makeFakeDeps());
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: '/nonexistent/does/not/exist', parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'cwd_invalid'); assert.equal(err.status, 400); return true; },
  );
});

test('createWorkerSession: feature_off when CTM_DELEGATED_WORKERS=0', async () => {
  const { dir, briefPath } = makeTmpProject();
  delegateWorker.configure(makeFakeDeps());
  const prior = process.env.CTM_DELEGATED_WORKERS;
  process.env.CTM_DELEGATED_WORKERS = '0';
  try {
    await assert.rejects(
      () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, parentAgentSessionId: LEAD }),
      (err) => { assert.equal(err.code, 'feature_off'); assert.equal(err.status, 400); return true; },
    );
  } finally {
    if (prior === undefined) delete process.env.CTM_DELEGATED_WORKERS;
    else process.env.CTM_DELEGATED_WORKERS = prior;
  }
});

test('createWorkerSession: route_unknown for an unlisted route id', async () => {
  const { dir, briefPath } = makeTmpProject();
  delegateWorker.configure(makeFakeDeps());
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'nope-route', model: 'm', parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'route_unknown'); assert.equal(err.status, 400); return true; },
  );
});

test('createWorkerSession: route_disabled for a disabled route id', async () => {
  const { dir, briefPath } = makeTmpProject();
  delegateWorker.configure(makeFakeDeps());
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'disabled-route', model: 'm', parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'route_disabled'); assert.equal(err.status, 400); return true; },
  );
});

// Codex symlinked-~/.codex-home detection.
function makeSymlinkedCodexHome({ allowTopLevel } = {}) {
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-home-'));
  const realCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-real-codex-'));
  if (allowTopLevel === true) {
    fs.writeFileSync(path.join(realCodexDir, 'config.toml'), 'allow_symlinked_codex_home = true\n\n[profiles.default]\nmodel = "x"\n');
  } else if (allowTopLevel === 'wrong-section') {
    fs.writeFileSync(path.join(realCodexDir, 'config.toml'), '[profiles.default]\nallow_symlinked_codex_home = true\n');
  } else {
    fs.writeFileSync(path.join(realCodexDir, 'config.toml'), '[profiles.default]\nmodel = "x"\n');
  }
  fs.symlinkSync(realCodexDir, path.join(homeRoot, '.codex'));
  return homeRoot;
}

test('createWorkerSession: codex_home_symlinked (400) when ~/.codex is a symlink and config.toml does not allow it; no token minted', async () => {
  const { dir, briefPath } = makeTmpProject();
  const homeRoot = makeSymlinkedCodexHome({ allowTopLevel: false });
  let mintCalls = 0;
  const deps = makeFakeDeps({
    homedir: () => homeRoot,
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true, running: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { mintCalls += 1; return 'ctmw_' + 'a'.repeat(32); },
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, agent: 'codex', parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'codex_home_symlinked'); assert.equal(err.status, 400); return true; },
  );
  assert.equal(mintCalls, 0, 'no token should be minted when the symlinked-home check refuses the create');
  assert.equal(deps._createdSessions.size, 0, 'no session row should be created');
});

test('createWorkerSession: a symlinked ~/.codex WITH allow_symlinked_codex_home=true at the top level proceeds', async () => {
  const { dir, briefPath } = makeTmpProject();
  const homeRoot = makeSymlinkedCodexHome({ allowTopLevel: true });
  const deps = makeFakeDeps({ homedir: () => homeRoot });
  delegateWorker.configure(deps);
  const result = await delegateWorker.createWorkerSession({ briefPath, cwd: dir, agent: 'codex', route: 'test-route-codex', model: 'm', parentAgentSessionId: LEAD });
  assert.equal(result.agent, 'codex');
});

test('createWorkerSession: allow_symlinked_codex_home=true INSIDE a [section] does not count (must be top-level)', async () => {
  const { dir, briefPath } = makeTmpProject();
  const homeRoot = makeSymlinkedCodexHome({ allowTopLevel: 'wrong-section' });
  const deps = makeFakeDeps({ homedir: () => homeRoot });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, agent: 'codex', parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'codex_home_symlinked'); return true; },
  );
});

test('createWorkerSession: a non-symlinked ~/.codex proceeds without the symlink check firing', async () => {
  const { dir, briefPath } = makeTmpProject();
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-plain-home-'));
  fs.mkdirSync(path.join(homeRoot, '.codex'), { recursive: true });
  const deps = makeFakeDeps({ homedir: () => homeRoot });
  delegateWorker.configure(deps);
  const result = await delegateWorker.createWorkerSession({ briefPath, cwd: dir, agent: 'codex', route: 'test-route-codex', model: 'm', parentAgentSessionId: LEAD });
  assert.equal(result.agent, 'codex');
});

test('createWorkerSession: a MISSING ~/.codex (never created) proceeds without the symlink check firing', async () => {
  const { dir, briefPath } = makeTmpProject();
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-missing-home-'));
  const deps = makeFakeDeps({ homedir: () => homeRoot });
  delegateWorker.configure(deps);
  const result = await delegateWorker.createWorkerSession({ briefPath, cwd: dir, agent: 'codex', route: 'test-route-codex', model: 'm', parentAgentSessionId: LEAD });
  assert.equal(result.agent, 'codex');
});

// a codex chat-translate route whose
// row carries NO model_deployments has an unknown context; the create path must fail closed with
// `model_context_unknown` (409) and never reach token mint / session create.
test('createWorkerSession: a codex route with no deployment row is refused model_context_unknown/409 and starts no process', async () => {
  const { dir, briefPath } = makeTmpProject();
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-nodeployment-home-'));
  fs.mkdirSync(path.join(homeRoot, '.codex'), { recursive: true });
  const deps = makeFakeDeps({
    homedir: () => homeRoot,
    // Same codex-servable row as CODEX_ROUTE_ROW, minus the deployment profile.
    listProviders: async () => [
      { id: CODEX_ROUTE_ID, enabled: true, base_url: 'http://127.0.0.1:1/v1', routable: true, upstream_apis: ['openai-chat'] },
    ],
  });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, agent: 'codex', route: CODEX_ROUTE_ID, model: CODEX_WIRE_MODEL, parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'model_context_unknown'); assert.equal(err.status, 409); return true; },
  );
  assert.equal(deps._createdSessions.size, 0, 'no session row when the deployment context is unknown');
  assert.equal(deps._callOrder.includes('mintWorkerToken'), false, 'the refusal is before token mint');
});

test('createWorkerSession: proxy_unready (503) when the proxy health probe fails; no session row created', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps({
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true, running: true }),
      waitForHealth: async () => false,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { throw new Error('should not be called'); },
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'proxy_unready'); assert.equal(err.status, 503); return true; },
  );
  assert.equal(deps._createdSessions.size, 0);
});

// F-A: server.js only auto-starts the proxy from a narrow set of
// callers (MEMDA_AUTH_METHOD==='oauth_proxy' at boot, or the setup page) -- a delegate
// against a proxy that was never started must self-heal by starting it, not 503 forever.
test('createWorkerSession: isRunning=false -> start() is called once, then health ok -> create proceeds', async () => {
  const { dir, briefPath } = makeTmpProject();
  let startCalls = 0;
  const deps = makeFakeDeps({
    oauthProxySupervisor: {
      isRunning: () => false,
      start: () => { startCalls += 1; return { ok: true, running: true }; },
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => 'ctmw_' + 'a'.repeat(32),
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  const result = await delegateWorker.createWorkerSession({ briefPath, cwd: dir, parentAgentSessionId: LEAD });
  assert.equal(result.agent, 'claude');
  assert.equal(startCalls, 1);
});

test('createWorkerSession: start() returning {ok:false} -> 503 proxy_unready', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps({
    oauthProxySupervisor: {
      isRunning: () => false,
      start: () => ({ ok: false, error: 'spawn failed' }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { throw new Error('should not be called'); },
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'proxy_unready'); assert.equal(err.status, 503); return true; },
  );
  assert.equal(deps._createdSessions.size, 0);
});

// F-B: the proxy's route table is only pushed from server.js's
// provider-mutation hooks -- a freshly-(re)started proxy has an empty table, so a
// non-builtin alias must get a route push before a token is minted for it.
// a fresh proxy's route table is empty until pushed --
// if the upstream reachability probe (which resolves the alias against that table,) ran
// BEFORE the push, it always 404'd route_unknown even for a route that legitimately exists.
// The order must be pushRoutesNow -> probeRoute -> mintWorkerToken.
test('createWorkerSession: non-builtin alias -> pushRoutesNow before probeRoute before mintWorkerToken', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps();
  delegateWorker.configure(deps);
  await delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'test-route', model: 'm', parentAgentSessionId: LEAD });
  const pushIdx = deps._callOrder.indexOf('pushRoutesNow');
  const probeIdx = deps._callOrder.indexOf('probeRoute');
  const mintIdx = deps._callOrder.indexOf('mintWorkerToken');
  assert.ok(pushIdx !== -1, `pushRoutesNow was not called: ${deps._callOrder.join(',')}`);
  assert.ok(probeIdx !== -1, `probeRoute was not called: ${deps._callOrder.join(',')}`);
  assert.ok(mintIdx !== -1, `mintWorkerToken was not called: ${deps._callOrder.join(',')}`);
  assert.ok(pushIdx < probeIdx, `expected pushRoutesNow before probeRoute, got: ${deps._callOrder.join(',')}`);
  assert.ok(probeIdx < mintIdx, `expected probeRoute before mintWorkerToken, got: ${deps._callOrder.join(',')}`);
});

test('createWorkerSession: builtin anthropic-oauth alias -> pushRoutesNow is NOT called', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps();
  delegateWorker.configure(deps);
  await delegateWorker.createWorkerSession({ briefPath, cwd: dir, parentAgentSessionId: LEAD }); // default route = anthropic-oauth
  assert.ok(!deps._callOrder.includes('pushRoutesNow'), `pushRoutesNow should not be called for the builtin alias: ${deps._callOrder.join(',')}`);
  assert.ok(deps._callOrder.includes('mintWorkerToken'));
});

test('createWorkerSession: pushRoutesNow rejecting -> 503 proxy_unready and no probe/mint', async () => {
  const { dir, briefPath } = makeTmpProject();
  let mintCalls = 0;
  let probeCalls = 0;
  const deps = makeFakeDeps({
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true, running: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => { throw new Error('proxy down'); },
      probeRoute: async () => { probeCalls += 1; return { reachable: true }; },
      mintWorkerToken: async () => { mintCalls += 1; return 'ctmw_' + 'a'.repeat(32); },
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'test-route', model: 'm', parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'proxy_unready'); assert.equal(err.status, 503); return true; },
  );
  assert.equal(probeCalls, 0, 'probeRoute must not run when the route push failed');
  assert.equal(mintCalls, 0);
  assert.equal(deps._createdSessions.size, 0);
});

test('createWorkerSession: upstream_unready (503) when the route upstream is not reachable', async () => {
  const { dir, briefPath } = makeTmpProject();
  const closedPort = await pickPortNumber();
  const deps = makeFakeDeps({
    listProviders: async () => [{ id: 'dead-route', enabled: true, base_url: `http://127.0.0.1:${closedPort}`, routable: true, upstream_apis: ['openai-chat'] }],
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true, running: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      // the probe itself now runs inside the proxy (over the admin channel,
      // using the route's caPem) -- faked here as an unreachable result, the same shape
      // GET /_admin/routes/<alias>/probe returns for a connect/TLS/timeout failure.
      probeRoute: async () => ({ reachable: false, error: 'ECONNREFUSED' }),
      mintWorkerToken: async () => { throw new Error('should not be called'); },
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'dead-route', model: 'm', parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'upstream_unready'); assert.equal(err.status, 503); return true; },
  );
  assert.equal(deps._createdSessions.size, 0);
});

// (Fix 3): _probeUpstream retries once after ~300ms within the same readiness
// budget, and the 503 must name the actual failing code@address pairs from BOTH
// attempts, never collapse to one opaque code.
test('createWorkerSession: upstream_unready retries the probe once, and the 503 carries code@address for both attempts', async () => {
  const { dir, briefPath } = makeTmpProject();
  let probeCalls = 0;
  const deps = makeFakeDeps({
    listProviders: async () => [{ id: 'box-a-route', enabled: true, base_url: 'https://box-a.test:8443/v1', routable: true, upstream_apis: ['openai-chat'] }],
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true, running: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => {
        probeCalls += 1;
        return {
          reachable: false,
          error: 'EHOSTUNREACH',
          errors: [{ code: 'EHOSTUNREACH', address: '192.0.2.74', port: 8443 }],
        };
      },
      mintWorkerToken: async () => { throw new Error('should not be called'); },
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'box-a-route', model: 'm', parentAgentSessionId: LEAD }),
    (err) => {
      assert.equal(err.code, 'upstream_unready');
      assert.equal(err.status, 503);
      assert.match(err.message, /EHOSTUNREACH@192\.0\.2\.74/);
      assert.equal((err.message.match(/EHOSTUNREACH@192\.0\.2\.74/g) || []).length, 2, 'both attempts must be named');
      return true;
    },
  );
  assert.equal(probeCalls, 2, 'exactly one retry (two total attempts)');
});

test('createWorkerSession: upstream_unready resolves clean if the retried probe succeeds', async () => {
  const { dir, briefPath } = makeTmpProject();
  let probeCalls = 0;
  const deps = makeFakeDeps({
    listProviders: async () => [{ id: 'flaky-route', enabled: true, base_url: 'https://flaky.test:8443/v1', routable: true, upstream_apis: ['openai-chat'] }],
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true, running: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => {
        probeCalls += 1;
        if (probeCalls === 1) return { reachable: false, error: 'ETIMEDOUT', errors: [{ code: 'ETIMEDOUT', address: 'fd00::1', port: 8443 }] };
        return { reachable: true, status: 200 };
      },
      mintWorkerToken: async () => 'ctmw_' + 'a'.repeat(32),
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  const result = await delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'flaky-route', model: 'm', parentAgentSessionId: LEAD });
  assert.ok(result.ctm_session_id);
  assert.equal(probeCalls, 2);
});

test('createWorkerSession: 201 shape, worker_sessions row fields, Claude default agent', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps();
  delegateWorker.configure(deps);
  const result = await delegateWorker.createWorkerSession({
    briefPath, cwd: dir, route: 'test-route', model: 'test-model', parentAgentSessionId: LEAD,
  });
  assert.ok(result.ctm_session_id);
  assert.equal(result.agent_session_id, result.ctm_session_id); // claude: deterministic --session-id
  assert.ok(result.report_path.includes(result.ctm_session_id));
  assert.equal(result.route, 'test-route');
  assert.equal(result.model, 'test-model');
  assert.equal(result.agent, 'claude');

  // the identity marker rides the SAME create msg (`workerRow`),
  // not the four agent_sessions fields -- this asserts the msg the fake createSession
  // received carried it, and that the resulting result.identity + a getWorkerSession
  // read-back both agree the row landed correctly. Caller door: the caller is the LIVE
  // LEAD now, so the canonicalisation is 'live' by construction -- the unresolved/owner
  // branches are covered by tests/delegate-worker-parent-resolution.test.js and
  // tests-integration/delegate-worker-identity-real-db.test.js (the owner refusal) instead.
  assert.equal(result.identity, 'marked');
  assert.equal(result.parent_resolution, 'live');
  assert.equal(result.parent_ctm_session_id, LEAD);
  assert.ok(deps._lastCreateMsg.workerRow, 'create msg must carry workerRow');
  assert.equal(deps._lastCreateMsg.workerRow.agent, 'claude');
  assert.equal(deps._lastCreateMsg.workerRow.route_alias, 'test-route');
  assert.equal(deps._lastCreateMsg.workerRow.model, 'test-model');
  assert.equal(deps._lastCreateMsg.workerRow.parent_input, LEAD);
  assert.equal(deps._lastCreateMsg.agentRole, 'worker', 'class at birth (lib/session-class.js): the in-memory create msg carries agentRole=worker; it is still never persisted');
  assert.equal(deps._lastCreateMsg.parentAgentSessionId, undefined, 'parentAgentSessionId must no longer ride the create msg');
  assert.equal(deps._lastCreateMsg.modelProvider, undefined, 'modelProvider must no longer ride the create msg');
  assert.equal(deps._lastCreateMsg.modelSelected, undefined, 'modelSelected must no longer ride the create msg');
  assert.equal(deps._lastCreateMsg.workerReportPath, undefined, 'report_path is never persisted (removal)');

  const row = deps.dbModule.getWorkerSession(result.ctm_session_id);
  assert.ok(row, 'worker_sessions row must exist');
  assert.equal(row.ctm_session_id, result.ctm_session_id);
  assert.equal(row.agent, 'claude');
  assert.equal(row.route_alias, 'test-route');
  assert.equal(row.model, 'test-model');
  assert.equal(row.parent_input, LEAD);
  assert.equal(row.parent_ctm_session_id, LEAD);

  // in-memory session markers the exit handler / submit-prompt extend read
  const session = deps.getSession(result.ctm_session_id);
  assert.equal(session.agentRole, 'worker');
  assert.match(session._workerToken, /^ctmw_[0-9a-f]{32}$/);
  assert.equal(session._workerAlias, 'test-route');
  assert.equal(session._workerAgent, 'claude');
});

// A marker failure must surface as an explicit `identity: 'unmarked'` field, never only a
// console.warn -- and it must NOT undo an already-spawned worker session (the create already
// succeeded; the identity write is a best-effort deferred follow-on, same as an ordinary
// session's startup_tasks write).
test('createWorkerSession: identity is "unmarked" (not a thrown error) when the deferred persistence write ultimately fails', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps({
    createSession: async (msg) => {
      // Simulates server.js's _startupPersistence resolving false after its own retry
      // chain gives up (_reportStartupTaskWriteFailed) -- the session is still live.
      const session = { id: msg.id, agentRole: '', lastActivity: Date.now(), _startupPersistence: Promise.resolve(false) };
      deps._createdSessions.set(msg.id, session);
      return session;
    },
  });
  delegateWorker.configure(deps);
  const result = await delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'test-route', model: 'm', parentAgentSessionId: LEAD });
  assert.equal(result.identity, 'unmarked');
  assert.ok(result.ctm_session_id, 'the worker session itself must still be created');

  const status = delegateWorker.getWorkerStatus(result.ctm_session_id);
  assert.equal(status.identity, 'unmarked');
});

test('createWorkerSession: default route/model fall back to anthropic-oauth/claude-sonnet-5', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps();
  delegateWorker.configure(deps);
  const result = await delegateWorker.createWorkerSession({ briefPath, cwd: dir, parentAgentSessionId: LEAD });
  assert.equal(result.route, delegateWorker.DEFAULT_ROUTE_ALIAS);
  assert.equal(result.model, delegateWorker.DEFAULT_MODEL);
});

test('createWorkerSession: env passed to createSession carries only the worker token + loopback base URL, no raw key', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps();
  delegateWorker.configure(deps);
  await delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'test-route', model: 'm', parentAgentSessionId: LEAD });
  const env = deps._lastCreateMsg.env;
  assert.match(env.ANTHROPIC_AUTH_TOKEN, /^ctmw_[0-9a-f]{32}$/);
  assert.match(env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:3459\/r\//);
  for (const key of Object.keys(env)) {
    assert.doesNotMatch(key, /(ANTHROPIC|OPENAI|VLLM|PORTKEY)_API_KEY|x-portkey/i);
  }
});

test('createWorkerSession: a.ctm.json env.ANTHROPIC_API_KEY is dropped for the worker', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps({
    findProjectConfig: () => ({ dir, file: path.join(dir, '.ctm.json'), data: { env: { ANTHROPIC_API_KEY: 'sk-real-secret', SOME_OTHER_VAR: 'keep-me' } } }),
  });
  delegateWorker.configure(deps);
  await delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'test-route', model: 'm', parentAgentSessionId: LEAD });
  const env = deps._lastCreateMsg.env;
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.SOME_OTHER_VAR, 'keep-me');
});

test('createWorkerSession: session create failure revokes the minted token', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps({
    createSession: async () => { throw new Error('spawn failed'); },
  });
  delegateWorker.configure(deps);
  await assert.rejects(() => delegateWorker.createWorkerSession({ briefPath, cwd: dir, parentAgentSessionId: LEAD }));
  assert.equal(deps._revoked.length, 1);
});

// a create failure anywhere between
// admit() and the launch actually landing must release the admission slot it reserved --
// otherwise a route that only ever sees failed launches would starve out real ones forever.
test('createWorkerSession: a create failure on an unheld route leaves admission.snapshot() unchanged', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps({
    createSession: async () => { throw new Error('spawn failed'); },
  });
  delegateWorker.configure(deps);
  await assert.rejects(() => delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'test-route', model: 'm', parentAgentSessionId: LEAD }));
  const after = workerAdmission.snapshot()['test-route'];
  assert.deepEqual(after, { recent_throttles: 0, throttled_until: null, quota_held: false, reason: null, refusals: 0, last_refusal_at: null });
  assert.deepEqual(Object.keys(workerAdmission.snapshot()), ['test-route']);

  // A second attempt (this time succeeding) is admitted -- nothing from the failure lingers.
  const deps2 = makeFakeDeps();
  delegateWorker.configure(deps2);
  const result = await delegateWorker.createWorkerSession({ briefPath, cwd: dir, route: 'test-route', model: 'm', parentAgentSessionId: LEAD });
  assert.ok(result.ctm_session_id);
});

test('getWorkerStatus: a LIVE worker with a report file is provisional, never report_ready (report_path is a pure function of the session id)', async () => {
  const deps = makeFakeDeps();
  delegateWorker.configure(deps);
  const someId = '11111111-1111-1111-1111-111111111111';
  const reportPath = path.join(deps.getDataDir(), 'worker-reports', `${someId}.md`);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, 'done');
  deps.getSession = () => ({});
  const status = delegateWorker.getWorkerStatus(someId);
  // (worker-report-ready-resumable): a report file on a still-running process is
  // not terminal, so the status stays on the live branch and the report is flagged provisional.
  assert.equal(status.status, 'starting');
  assert.equal(status.report_present, true);
  assert.equal(status.report_provisional, true);
  assert.equal(status.report_path, reportPath);
});

test('getWorkerStatus: exited when session is gone but the DB row remains', async () => {
  const deps = makeFakeDeps();
  deps.getSession = () => null;
  deps.dbModule.getAgentSessionByCtmId = () => ({ agent_role: 'worker' });
  delegateWorker.configure(deps);
  const status = delegateWorker.getWorkerStatus('22222222-2222-2222-2222-222222222222');
  assert.equal(status.status, 'exited');
  assert.equal(status.report_present, false);
  assert.equal(status.exitCode, null);
});

// (Fix 2): server.js's PTY-exit handler never
// auto-restarts a worker session and stamps session._exitCode unconditionally
// (deleteSession:false keeps the in-memory row around) -- a worker that crashed with a
// non-zero exit must derive 'failed' with that exact exitCode, never 'starting' forever.
test('getWorkerStatus: failed with the exit code when the (still-resident) session exited non-zero', async () => {
  const deps = makeFakeDeps();
  deps.getSession = () => ({ agentRole: 'worker', _exitCode: 1 });
  deps.dbModule.getAgentSessionByCtmId = () => ({ agent_role: 'worker' });
  delegateWorker.configure(deps);
  const status = delegateWorker.getWorkerStatus('33333333-3333-3333-3333-333333333333');
  assert.equal(status.status, 'failed');
  assert.equal(status.exitCode, 1);
});

test('getWorkerStatus: exitCode is null while the session is still running (no _exitCode yet)', async () => {
  const deps = makeFakeDeps();
  deps.getSession = () => ({ agentRole: 'worker' });
  delegateWorker.configure(deps);
  const status = delegateWorker.getWorkerStatus('44444444-4444-4444-4444-444444444444');
  assert.equal(status.exitCode, null);
});

// Security fix (path traversal via GET /api/sessions/:id/worker-status?include_report=1):
// a non-UUID-shaped id (traversal or otherwise) must be rejected
// BEFORE any fs/DB access, never silently coerced into a path.
test('getWorkerStatus: session_invalid (400) for a path-traversal-shaped id; no fs/DB access', async () => {
  const deps = makeFakeDeps();
  let getSessionCalled = false;
  let dbReadCalled = false;
  deps.getSession = () => { getSessionCalled = true; return null; };
  deps.dbModule.getAgentSessionByCtmId = () => { dbReadCalled = true; return null; };
  delegateWorker.configure(deps);
  assert.throws(
    () => delegateWorker.getWorkerStatus('../../../etc/passwd'),
    (err) => { assert.equal(err.code, 'session_invalid'); assert.equal(err.status, 400); return true; },
  );
  assert.equal(getSessionCalled, false, 'must reject before touching the session map');
  assert.equal(dbReadCalled, false, 'must reject before touching the DB');
});

test('getWorkerStatus: session_invalid (400) for a plain non-uuid id', async () => {
  const deps = makeFakeDeps();
  delegateWorker.configure(deps);
  assert.throws(
    () => delegateWorker.getWorkerStatus('not-a-uuid'),
    (err) => { assert.equal(err.code, 'session_invalid'); assert.equal(err.status, 400); return true; },
  );
});

// mcp_servers/effort validation happens BEFORE _resolveRoute / token mint -- an unknown
// server name or an out-of-enum effort must mint no token and create no session.
test('createWorkerSession: mcp_server_unknown (400) for an unresolvable mcpServers name; no token minted, no session created', async () => {
  const { dir, briefPath } = makeTmpProject();
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-mcphome-'));
  let mintCalls = 0;
  const deps = makeFakeDeps({
    homedir: () => homeRoot,
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true, running: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { mintCalls += 1; return 'ctmw_' + 'a'.repeat(32); },
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, mcpServers: ['nope'], parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'mcp_server_unknown'); assert.equal(err.status, 400); assert.match(err.message, /nope/); return true; },
  );
  assert.equal(mintCalls, 0, 'no token should be minted when an mcp server name is unresolvable');
  assert.equal(deps._createdSessions.size, 0, 'no session row should be created');
});

test('createWorkerSession: a known mcpServers name reaches the launched Claude argv', async () => {
  const { dir, briefPath } = makeTmpProject();
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-mcphome-'));
  fs.writeFileSync(path.join(homeRoot, '.claude.json'), JSON.stringify({
    mcpServers: { 'memda': { command: 'node', args: ['memda-mcp-stdio.js'] } },
  }));
  const deps = makeFakeDeps({ homedir: () => homeRoot });
  delegateWorker.configure(deps);
  await delegateWorker.createWorkerSession({ briefPath, cwd: dir, mcpServers: ['memda'], parentAgentSessionId: LEAD });
  // The config rides as ONE `--mcp-config=<json>` token (the bare flag is variadic and would
  // swallow a positional prompt -- see lib/lifecycle-wake-experiment.js#claudeMcpConfigArgs).
  const mcpConfigToken = deps._lastCreateMsg.args.find((a) => String(a).startsWith('--mcp-config='));
  assert.ok(mcpConfigToken, deps._lastCreateMsg.args.join(' '));
  assert.equal(deps._lastCreateMsg.args.includes('--mcp-config'), false);
  // CTM_PROBE_DOOR is on by default, so the launch ALSO carries the ctm-probe stdio mount
  // (`lib/lane-probe/mount.js`). Build the expected entry with the SAME helper the launch builder
  // calls (`buildProbeMount` -> the shim path, the capability FILE under this run's data dir, this
  // CTM's own port), so the entry cannot drift from the launch builder.
  const probeMount = buildProbeMount({
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    tokenPath: path.join(getDataDir(), TOKENS_DIR_REL, deps._lastCreateMsg.id),
  });
  assert.deepEqual(JSON.parse(mcpConfigToken.slice('--mcp-config='.length)), {
    mcpServers: {
      'memda': { command: 'node', args: ['memda-mcp-stdio.js'] },
      'ctm-probe': probeClaudeServerEntry(probeMount),
    },
  });
});

test('createWorkerSession: effort_invalid (400) for an out-of-enum effort; no token minted, no session created', async () => {
  const { dir, briefPath } = makeTmpProject();
  let mintCalls = 0;
  const deps = makeFakeDeps({
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true, running: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { mintCalls += 1; return 'ctmw_' + 'a'.repeat(32); },
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
  });
  delegateWorker.configure(deps);
  await assert.rejects(
    () => delegateWorker.createWorkerSession({ briefPath, cwd: dir, effort: 'max', parentAgentSessionId: LEAD }),
    (err) => { assert.equal(err.code, 'effort_invalid'); assert.equal(err.status, 400); return true; },
  );
  assert.equal(mintCalls, 0, 'no token should be minted for an invalid effort');
  assert.equal(deps._createdSessions.size, 0, 'no session row should be created');
});

test('createWorkerSession: a valid effort reaches the launched Claude argv', async () => {
  const { dir, briefPath } = makeTmpProject();
  const deps = makeFakeDeps();
  delegateWorker.configure(deps);
  await delegateWorker.createWorkerSession({ briefPath, cwd: dir, effort: 'low', parentAgentSessionId: LEAD });
  const effortIdx = deps._lastCreateMsg.args.indexOf('--effort');
  assert.ok(effortIdx > 0, deps._lastCreateMsg.args.join(' '));
  assert.equal(deps._lastCreateMsg.args[effortIdx + 1], 'low');
});

// A delegated worker's exit on the PRIMARY CREATE path must keep its status
// readable -- see packages/ctm/lib/session-create/response.js's onPtyExit): this
// file's fakes never route through response.js's real PTY-exit handler (createSession
// above is a total stub, and delegate-worker.js's getWorkerStatus only reads whatever
// shape `deps.getSession()` hands back -- already covered by the tests above). These
// tests instead exercise the REAL response.js source with node:vm, the same technique
// tests/provider-exit-quiesce.test.js uses to prove exit-tail behavior without booting a
// real PTY: slice the exact onPtyExit region this change made, run it with every free
// variable it closes over stubbed to record calls, and assert on the resulting state.
const vm = require('node:vm');
const RESPONSE_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'lib', 'session-create', 'response.js'),
  'utf8',
);

// Slice 1: from the shutdown/parking early-return guards through the shouldAutoRestart
// computation. Proves (1) _exitCode is stamped unconditionally before the auto-restart
// decision, and (2) a worker session's shouldAutoRestart is always false even when the
// underlying gate (_shouldAutoRestartExitedSession) would otherwise say yes -- the
// step-3 guard this change adds in response.js (mirrors server.js's attached-path
// `!isWorkerSession` guard).
async function runAutoRestartSlice({ agentRole, exitCode, gateWouldAllowRestart }) {
  const startMarker = 'if (runtime.session._parking) return;';
  // (codex-self-update-in-session): the gate call now ends with the updater-exit input.
  const endMarker = 'updatedAgent: codexUpdateExit.updated,\n      });';
  const start = RESPONSE_SOURCE.indexOf(startMarker);
  assert.ok(start >= 0, 'anchor not found: ' + startMarker);
  const endAnchor = RESPONSE_SOURCE.indexOf(endMarker, start);
  assert.ok(endAnchor > start, 'anchor not found: ' + endMarker);
  const end = endAnchor + endMarker.length;
  const body = RESPONSE_SOURCE.slice(start, end);

  const runtime = {
    id: 'worker-sess-1',
    session: { _parking: false, agentRole, _autoRestartCount: 0, _intentionalKill: false },
    detectAgentType: () => 'claude',
  };
  const sandbox = {
    runtime,
    exitCode,
    signal: null,
    exitedBeforeResumeReady: false,
    _isShuttingDown: false,
    canResumeAgent: () => true,
    isSessionResumeBlocked: () => false,
    _shouldAutoRestartExitedSession: () => gateWouldAllowRestart,
    // the slice now calls the helper and the (async) updater-exit detector; neither applies here.
    _blockCodexProviderMissingResumeExit: () => null,
    detectCodexUpdateExit: async () => ({ updated: false, reason: 'not_codex' }),
    sessionPolicy: require(path.join(__dirname, '..', 'lib', 'session-class.js')).sessionPolicy,
    module: { exports: {} },
  };
  vm.createContext(sandbox);
  await vm.runInContext(`(async function () {\n${body}\nmodule.exports = { isWorkerSession, shouldAutoRestart };\n})();`, sandbox);
  return { runtime, result: sandbox.module.exports };
}

test('onPtyExit slice: worker exit stamps _exitCode and never auto-restarts even if the gate would allow it', async () => {
  const { runtime, result } = await runAutoRestartSlice({ agentRole: 'worker', exitCode: 2, gateWouldAllowRestart: true });
  assert.equal(runtime.session._exitCode, 2, '_exitCode must be stamped unconditionally, before the restart decision');
  assert.equal(result.isWorkerSession, true);
  assert.equal(result.shouldAutoRestart, false, 'a worker exit is terminal -- never auto-restart, regardless of the gate');
});

test('onPtyExit slice: worker exit 0 also stamps _exitCode and never auto-restarts', async () => {
  const { runtime, result } = await runAutoRestartSlice({ agentRole: 'worker', exitCode: 0, gateWouldAllowRestart: false });
  assert.equal(runtime.session._exitCode, 0);
  assert.equal(result.isWorkerSession, true);
  assert.equal(result.shouldAutoRestart, false);
});

test('onPtyExit slice: a NON-worker session is unaffected by the new guard (regression)', async () => {
  const { runtime, result } = await runAutoRestartSlice({ agentRole: '', exitCode: 1, gateWouldAllowRestart: true });
  assert.equal(runtime.session._exitCode, 1);
  assert.equal(result.isWorkerSession, false);
  assert.equal(result.shouldAutoRestart, true, 'non-worker restart gating must be unchanged by this WP');
});

// Slice 2: the retireExitedSession body inside completeNormalExit. Proves (1) a worker
// session's terminal teardown calls _destroySession with { deleteSession: false } so
// getWorkerStatus keeps reading _workerTurnCount/lastActivity/_exitCode off the retained
// session, and (2) a non-worker session exiting through the same path is
// still fully removed from the session map -- no options object at all, same as today
async function runRetireExitedSessionSlice({ isWorkerSession }) {
  const startMarker = 'const retireExitedSession = async () => {';
  const endMarker = '};\n        scheduleExitedSessionRetire(retireExitedSession, setTimer);';
  const start = RESPONSE_SOURCE.indexOf(startMarker);
  assert.ok(start >= 0, 'anchor not found: ' + startMarker);
  const endAnchor = RESPONSE_SOURCE.indexOf(endMarker, start);
  assert.ok(endAnchor > start, 'anchor not found: ' + endMarker);
  const end = endAnchor + '};'.length;
  const body = RESPONSE_SOURCE.slice(start, end);

  const destroySessionCalls = [];
  const runtime = {
    id: 'sess-1',
    session: {},
    broadcastSessionList: () => {},
    _destroySession: (...args) => { destroySessionCalls.push(args); return Promise.resolve(); },
  };
  const sandbox = {
    runtime,
    isWorkerSession,
    console: { error: () => {}, log: () => {} },
    Promise,
    _clearApprovalTransitionSnapshotTimer: () => {},
    _reportWorkerIpc: () => {},
    agentSessionKernel: { forgetSession: () => {} },
    sessionDiagnostics: { clear: () => {} },
    _clearScrollbackOnDbOwner: () => Promise.resolve(),
    queueEngine: { onSessionExit: () => {} },
    cleanAutoApprovalBuffer: () => {},
    cleanIdleNotify: () => {},
    statusHooks: { unregisterSession: () => {} },
    _sessionStream: null,
    requestTargetedConversationImport: () => Promise.resolve(),
    module: { exports: {} },
  };
  vm.createContext(sandbox);
  await vm.runInContext(`${body}\nretireExitedSession();`, sandbox);
  return destroySessionCalls;
}

test('retireExitedSession slice: a worker session is destroyed with { deleteSession: false }', async () => {
  const calls = await runRetireExitedSessionSlice({ isWorkerSession: true });
  assert.equal(calls.length, 1);
  const [id, reason, options] = calls[0];
  assert.equal(id, 'sess-1');
  assert.equal(reason, 'process-teardown');
  // Not deepEqual: `options` is a vm-context object literal, so it is "same structure but
  // not reference-equal" (different realm Object.prototype) under assert/strict's
  // deepStrictEqual -- compare the field directly instead.
  assert.equal(options.deleteSession, false);
  // the teardown is fenced on the session object it captured.
  assert.deepEqual(Object.keys(options), ['deleteSession', 'expectSession']);
  assert.ok(options.expectSession && typeof options.expectSession === 'object');
});

test('retireExitedSession slice: a NON-worker session is destroyed with no options (fully removed, regression)', async () => {
  const calls = await runRetireExitedSessionSlice({ isWorkerSession: false });
  assert.equal(calls.length, 1);
  const [id, reason, options] = calls[0];
  assert.equal(id, 'sess-1');
  assert.equal(reason, 'process-teardown');
  // no deleteSession override (fully removed); only the captured-session fence.
  assert.deepEqual(Object.keys(options), ['expectSession']);
  assert.ok(options.expectSession && typeof options.expectSession === 'object');
});
