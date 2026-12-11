const S = require('../state');
const http = require('node:http');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');



function setup() {
  S.testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-test-'));
  S.brain.initDb(path.join(S.testDir, 'test.db'));
  S.brain.setOwner('name', 'Test User');
}

function teardown() {
  try { S.brain.closeDb(); } catch {}
  if (S.testDir) fs.rmSync(S.testDir, { recursive: true, force: true });
}

function runToolAfterBrainClose({
  role,
  name = 'search_memories',
  args = { query: 'graphite telemetry', limit: 5 },
} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-uninit-search-'));
  const script = `
    const path = require('path');
    process.env.MEMDA_DATA_DIR = ${JSON.stringify(dataDir)};
    process.env.MEMDA_BACKUP_DIR = path.join(${JSON.stringify(dataDir)}, 'backups');
    delete process.env.CTM_PROCESS_ROLE;
    delete process.env.MEMDA_MCP_LOOKUP_WORKER;
    // Seeding the fixture DB is a migrating open, so it runs as the owner;
    // the role under test is applied below, right before MCP opens the brain itself.
    process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
    const brain = require('./brain');
    brain.initDb();
    brain.insertMemory({
      source: 'test',
      source_id: 'uninit-mcp-search',
      memory_type: 'message',
      content: 'Graphite telemetry queue confirms the synthetic MCP search probe.',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    brain.closeDb(true);
    ${role ? `process.env.MEMDA_PROCESS_ROLE = ${JSON.stringify(role)};` : 'delete process.env.MEMDA_PROCESS_ROLE;'}
    const { executeTool } = require('./mcp-server');
    executeTool(${JSON.stringify(name)}, ${JSON.stringify(args)})
      .then(result => {
        process.stdout.write(JSON.stringify(result));
      })
      .catch(err => {
        console.error(err && (err.stack || err.message) || err);
        process.exit(1);
      });
  `;
  const env = { ...process.env };
  env.MEMDA_DATA_DIR = dataDir;
  env.MEMDA_BACKUP_DIR = path.join(dataDir, 'backups');
  delete env.CTM_PROCESS_ROLE;
  delete env.MEMDA_MCP_LOOKUP_WORKER;
  if (role) env.MEMDA_PROCESS_ROLE = role;
  else delete env.MEMDA_PROCESS_ROLE;
  const child = S.spawnSync(process.execPath, ['-e', script], {
    cwd: path.join(S.__dirname, '..'),
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  try {
    assert.equal(child.status, 0, child.stderr || child.stdout);
    return JSON.parse(child.stdout);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// handler tests for the four delegated-worker MCP tools against a stubbed CTM -- a plain
// http server on a leased port answering the routes lib/api/sessions.js's delegate/
// worker-status/submit-prompt handlers and packages/agent/http/model-admin.js's
// models/providers+defaults handlers actually expose. executeTool() is called directly
// (no JSON-RPC envelope needed) so a thrown Error's message is asserted verbatim; the
// wrapping into `{isError:true, content:[{text:'Error: <code>: <detail>'}]}` happens one
// layer up in handleMcpMessage's generic tools/call catch (already covered by every other
// tool's error path in this file) and is not re-tested here.
function pagedWorkerBody(models) {
  const byProvider = {};
  for (const row of models) {
    if (row.enabled === 0 || row.enabled === false) continue;
    const display = row.display_name && row.display_name !== row.model_id ? row.display_name : null;
    const entry = row.identity_id ? [row.model_id, display, row.identity_id] : (display ? [row.model_id, display] : row.model_id);
    (byProvider[row.provider_id] = byProvider[row.provider_id] || []).push(entry);
  }
  return { projection: 'worker', by_provider: byProvider, next_page_token: '', total_size: models.length };
}

function respond(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}
function storeDelegatePref(scope_key, lane, model, route_id = '') {
  return S.delegatePrefStore.putDelegatePref(S.brain.getDb(), { scope_key, lane, model, route_id });
}
function useBuiltInRoutedDefault(agent = 'claude') {
  storeDelegatePref(`default:${agent}`, 'routed', 'claude-sonnet-5', 'anthropic-oauth');
}

// A native answer is a SELECTION, never a launch -- execution_state/context_transport say so
// explicitly and the resolved agent/harness/profile ride along, so a lead can never read
// `ok:true` as "a worker started". The additive fields live in ONE place so every native
// expectation below stays a complete-object assertion (never a partial match).
function nativeAnswer(agent, fields) {
  return {
    ...fields,
    execution_state: 'resolved_native',
    context_transport: 'brief',
    agent,
    harness: agent === 'codex' ? 'codex-cli' : 'claude-code',
    worker_profile: 'implementation',
    // Every native answer names what the RUNNING lead was launched with -- 'unknown'
    // unless CTM's parent lookup reported applied launch metadata for the resolved live lead.
    native_launch_constraints: fields.native_launch_constraints || { state: 'unknown' },
  };
}

// The delegate handler now ALWAYS fetches the route listing first
// (it is the one writer of the final route/model pair), so every case below
// stubs the three GET /api/models/* endpoints the listing needs, even when
// route/model are already given explicitly.
function baseRoutesPlan() {
  return {
    'GET /api/models/providers': { status: 200, body: { providers: [] } },
    'GET /api/models/registry': { status: 200, body: { models: [] } },
  };
}

// The exact-id shortcut must NOT silently pick the first
// route it finds when several eligible routes carry the SAME model id and no
// `route` was given -- that must go through resolveWorkerModel()'s own rule
// (default route wins, else model_ambiguous), never a first-match guess.
function twoRoutesSharedModelPlan(extra) {
  return {
    'GET /api/models/providers': { status: 200, body: { providers: [
      { id: 'openai-env', name: 'OpenAI Env', type: 'openai', base_url: 'https://api.openai.com', enabled: true, upstream_apis: ['openai-responses', 'openai-chat'] },
      { id: 'openai-marketplace', name: 'OpenAI Marketplace', type: 'openai', base_url: 'https://marketplace.test', enabled: true, upstream_apis: ['openai-responses', 'openai-chat'] },
    ] } },
    'GET /api/models/registry': { status: 200, body: { models: [
      { id: 'openai-env:gpt-5.6-terra', provider_id: 'openai-env', model_id: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra', enabled: 1 },
      { id: 'openai-marketplace:gpt-5.6-terra', provider_id: 'openai-marketplace', model_id: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra', enabled: 1 },
    ] } },
    ...extra,
  };
}

// (mcp-server.test.js silent exit hang): resolve on 'listening' AND reject on
// 'error'. The pre-fix shape -- `new Promise((resolve) => server.listen(port, host,
// resolve))` -- can NEVER settle when the bind fails, and node:test swallows the
// resulting unhandled 'error' event, so the suite's `before` hook hangs with no TAP
// failure line at all: the file just sits there until the launcher's post-test-stall
// grace kills it (that is the "exit hang" this task chased -- it is a stalled hook,
// not a leaked timer). A port that is already bound (a sibling test process, or any
// other listener in the host's reserved band) is the trigger; the failure is now
// loud and immediate instead.
function listenStubServer(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

function installDelegatedWorkerFixture() {
  S.before(async () => {
    setup();
    S.server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const body = bodyText ? JSON.parse(bodyText) : {};
        const url = new URL(req.url, S.baseUrl);
        S.requestLog.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
        const key = `${req.method} ${url.pathname}`;
        const plan = (S.responsePlan && (S.responsePlan[key] || S.responsePlan['*'])) || null;
        if (!plan) return respond(res, 404, { error: 'no_stub', detail: key });
        const planBody = typeof plan.body === 'function' ? plan.body({ url, body }) : plan.body;
        // The stubs below describe registry rows flat; serve them as the paged worker projection.
        if (key === 'GET /api/models/registry' && planBody && Array.isArray(planBody.models)) return respond(res, plan.status, pagedWorkerBody(planBody.models));
        return respond(res, plan.status, planBody);
      });
    });
    // Bind an OS-chosen ephemeral port and KEEP that handle. The leased
    // CTM_TEST_RESERVED_PORTS number exists for a port that must be told to a CHILD
    // before anything can bind it (tests/helpers/reserved-ports.js); this fixture
    // binds in-process and hands the number to nobody, so the lease bought nothing
    // while its 3019x band is shared with other listeners on the host. Binding 0
    // removes the collision outright -- and rule H-8 is satisfied because the port
    // is read back from .address() rather than thrown away.
    await listenStubServer(S.server, 0);
    S.baseUrl = `http://127.0.0.1:${S.server.address().port}`;
  });

  S.after(async () => {
    // close() waits for open keep-alive sockets, so drop them first; and only
    // wait on a listener that is actually up, so a failed bind can never turn teardown
    // into the same never-settling hook.
    if (S.server) {
      if (typeof S.server.closeAllConnections === 'function') S.server.closeAllConnections();
      if (S.server.listening) await new Promise((resolve, reject) => S.server.close((error) => (error ? reject(error) : resolve())));
    }
    teardown();
  });

  S.beforeEach(() => {
    S.requestLog = [];
    S.responsePlan = {};
    S.brain.getDb().exec('DELETE FROM delegate_model_prefs');
    S.savedEnv = {
      CTM_API_BASE_URL: process.env.CTM_API_BASE_URL,
      CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
      CTM_SESSION_ID: process.env.CTM_SESSION_ID,
    };
    process.env.CTM_API_BASE_URL = S.baseUrl;
    delete process.env.CODEX_THREAD_ID;
    delete process.env.CTM_SESSION_ID;
  });
  S.afterEach(() => {
    for (const [key, value] of Object.entries(S.savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    S.ctmContextClient.resetApiState();
  });
}

// Regression guard: the stub CTM server's bind path must SURFACE a failure,
// never leave the suite's `before` hook pending. Deterministic -- it holds a port with
// a second listener and asserts the fixture's own bind helper rejects with EADDRINUSE
// well inside a few seconds, so the pre-fix shape (a resolve-only promise, which
// produced no failure line and no exit until the launcher's post-test-stall grace)
// fails here loudly instead of silently hanging the file.
function stubServerBindTests() {
  S.it('stub CTM server: a port that is already bound rejects the bind instead of hanging it', async () => {
    const blocker = http.createServer(() => {});
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    const server = http.createServer(() => {});
    let hangTimer = null;
    try {
      const raced = await Promise.race([
        listenStubServer(server, blocker.address().port).then(
          () => ({ outcome: 'resolved' }),
          (error) => ({ outcome: 'rejected', code: error && error.code }),
        ),
        new Promise((resolve) => { hangTimer = setTimeout(() => resolve({ outcome: 'pending' }), 3000); }),
      ]);
      assert.equal(raced.outcome, 'rejected', 'a bind that cannot succeed must reject the fixture, not stall the hook');
      assert.equal(raced.code, 'EADDRINUSE');
    } finally {
      clearTimeout(hangTimer);
      await new Promise((resolve) => blocker.close(resolve));
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    }
  });
}

function delegatedWorkerRouteListingTests() {
  // These row shapes are copied from the real code, not invented --
  // provider rows from packages/agent/http/model-admin.js:1338 (GET /api/models/providers, spreads
  // the model_providers columns: id/name/type/enabled/...) and registry rows from
  // packages/agent/lib/model-registry-public-row.js's projectPublicRegistryModel (GET
  // /api/models/registry: id/provider_id/model_id/enabled/...).
  S.it('memda_list_worker_routes: no default pref falls back to the built-in default; routes carry their enabled registry models', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'box-a-flash', name: 'Box A', type: 'openai-compatible-chat', base_url: 'https://box-a.test/v1', enabled: true, auth_method: 'api_key' },
        { id: 'disabled-row', name: 'Disabled', type: 'anthropic', base_url: '', enabled: false, auth_method: 'api_key' },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        {
          id: 'reg-box-a-1', provider_id: 'box-a-flash', model_id: 'qwen3.8-flash-next',
          display_name: 'Qwen3.8 Flash Next', enabled: 1, provider_name: 'Box A', provider_type: 'openai-compatible-chat',
        },
        {
          id: 'reg-box-a-2', provider_id: 'box-a-flash', model_id: 'qwen3.8-flash-disabled',
          display_name: 'Disabled model', enabled: 0, provider_name: 'Box A', provider_type: 'openai-compatible-chat',
        },
      ] } },
    };
    const result = await S.executeTool('memda_list_worker_routes', {});
    assert.equal(result.default.route, 'anthropic-oauth');
    assert.equal(result.default.model, 'claude-sonnet-5');
    const routes = result.routes;
    const routeIds = routes.map((r) => r.route);
    assert.ok(routeIds.includes('anthropic-oauth'));
    assert.ok(routeIds.includes('box-a-flash'));
    assert.ok(!routeIds.includes('disabled-row'), 'disabled provider rows must not be listed');
    const flashRoute = routes.find((r) => r.route === 'box-a-flash');
    assert.deepStrictEqual(flashRoute.models, ['qwen3.8-flash-next'], 'disabled registry models are excluded');
    assert.equal(flashRoute.model, 'qwen3.8-flash-next', 'non-default route falls back to its first enabled model');
  });

  // Admission overlay reports both known retry windows and quota-held state with an
  // unknown reset time. A bare refusal count alone does not change route health.
  S.it('memda_list_worker_routes: merges health:throttled + throttled_until from GET /api/sessions/delegate/admission onto the matching route', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.AI', type: 'anthropic', base_url: 'https://zai.example/v1', enabled: true, auth_method: 'api_key' },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [] } },
      'GET /api/sessions/delegate/admission': { status: 200, body: {
        'zai-default': { recent_throttles: 2, throttled_until: '2026-09-27T00:05:00.000Z', quota_held: false, reason: 'provider_retry_after', refusals: 3 },
        'anthropic-oauth': { recent_throttles: 0, quota_held: true, throttled_until: null, reason: 'quota_held', refusals: 0 },
      } },
    };
    const result = await S.executeTool('memda_list_worker_routes', {});
    const zai = result.routes.find((r) => r.route === 'zai-default');
    const builtIn = result.routes.find((r) => r.route === 'anthropic-oauth');
    assert.equal(zai.health, 'throttled');
    assert.equal(zai.throttled_until, '2026-09-27T00:05:00.000Z');
    assert.equal(builtIn.health, 'throttled', 'quota-held route is throttled even with unknown reset');
    assert.equal(builtIn.quota_held, true);
    assert.equal(builtIn.throttled_until, null, 'unknown reset remains null');
    assert.equal(zai.reason, 'provider_retry_after');
    assert.equal(zai.refusals, 3);
    assert.equal(builtIn.reason, 'quota_held');
    assert.ok(!JSON.stringify(result).includes('"inflight"'), 'no inflight anywhere in the listing');
  });

  S.it('memda_list_worker_routes: an admission-endpoint failure leaves every route health as already computed', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [] } },
      'GET /api/models/registry': { status: 200, body: { models: [] } },
      // No stub for GET /api/sessions/delegate/admission -- respond() 404s ('no_stub'),
      // which delegateAdmission() surfaces as a thrown error; the listing must still return.
    };
    const result = await S.executeTool('memda_list_worker_routes', {});
    const builtIn = result.routes.find((r) => r.route === 'anthropic-oauth');
    assert.equal(builtIn.health, 'unknown');
  });

  S.it('memda_list_worker_routes: the default route/model is the routed default:<agent> pref, read from the brain', async () => {
    storeDelegatePref('default:claude', 'routed', 'qwen3.8-flash-next', 'box-a-flash');
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'box-a-flash', name: 'Box A', type: 'openai-compatible-chat', base_url: 'https://box-a.test/v1', enabled: true, auth_method: 'api_key' },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        {
          id: 'box-a-flash:qwen3.8-flash-next', provider_id: 'box-a-flash', model_id: 'qwen3.8-flash-next',
          display_name: 'Qwen3.8 Flash Next', enabled: 1, provider_name: 'Box A', provider_type: 'openai-compatible-chat',
        },
      ] } },
    };
    const result = await S.executeTool('memda_list_worker_routes', {});
    assert.equal(result.default.route, 'box-a-flash', 'route id came from the stored pref, not provider_name');
    assert.equal(result.default.model, 'qwen3.8-flash-next');
    const flashRoute = result.routes.find((r) => r.route === 'box-a-flash');
    assert.equal(flashRoute.model, 'qwen3.8-flash-next', 'the default route surfaces the stored model, not just its first enabled model');
    assert.ok(!S.requestLog.some((r) => r.path === '/api/models/defaults'), 'the retired defaults endpoint is no longer read');
  });

  // A default pref that is not routed (native or inherit) names no route, so the listing keeps the
  // built-in as its tie-break default and every other route its own first enabled model.
  S.it('memda_list_worker_routes: a native default pref leaves the built-in as the listing default', async () => {
    storeDelegatePref('default:claude', 'native', 'opus');
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'box-a-flash', name: 'Box A', type: 'openai-compatible-chat', base_url: 'https://box-a.test/v1', enabled: true, auth_method: 'api_key' },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        {
          id: 'reg-box-a-1', provider_id: 'box-a-flash', model_id: 'qwen3.8-flash-next',
          display_name: 'Qwen3.8 Flash Next', enabled: 1, provider_name: 'Box A', provider_type: 'openai-compatible-chat',
        },
      ] } },
    };
    const result = await S.executeTool('memda_list_worker_routes', {});
    assert.equal(result.default.route, 'anthropic-oauth');
    assert.equal(result.default.model, 'claude-sonnet-5');
    const flashRoute = result.routes.find((r) => r.route === 'box-a-flash');
    assert.equal(flashRoute.model, 'qwen3.8-flash-next');
  });

  // Each row's `agents`/`kind`/`upstream_apis` now come straight off the
  // redacted provider feed's upstream_apis via servableAgents() -- never the deleted
  // per-type guess. An unroutable row (portkey_gateway) stays LISTED, with agents:[] and the
  // reason surfaced in `note`, never filtered out.
  S.it('memda_list_worker_routes: agents/upstream_apis/kind derive from upstream_apis; unroutable rows stay listed', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'portkey-modal', name: 'Portkey Modal', type: 'openai-compatible-chat', base_url: 'https://portkey.test/v1', enabled: true, routable: true, upstream_apis: ['openai-chat'] },
        { id: 'portkey-openai', name: 'Portkey OpenAI', type: 'openai', base_url: 'https://portkey.test/v1', enabled: true, routable: true, upstream_apis: ['openai-responses', 'openai-chat'] },
        { id: 'anthropic-row', name: 'Anthropic', type: 'anthropic', base_url: 'https://api.anthropic.com', enabled: true, routable: true, upstream_apis: ['anthropic-messages'] },
        { id: 'pk-gateway', name: 'Portkey Gateway Credential', type: 'portkey_gateway', base_url: '', enabled: true, routable: false, unroutable_reason: 'gateway_credential_row', upstream_apis: [] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [] } },
    };
    const result = await S.executeTool('memda_list_worker_routes', {});
    const byRoute = Object.fromEntries(result.routes.map((r) => [r.route, r]));

    assert.deepStrictEqual(byRoute['portkey-modal'].agents, ['claude', 'codex']);
    assert.equal(byRoute['portkey-modal'].kind, 'openai-chat');
    assert.deepStrictEqual(byRoute['portkey-modal'].upstream_apis, ['openai-chat']);

    assert.deepStrictEqual(byRoute['portkey-openai'].agents, ['claude', 'codex']);
    assert.equal(byRoute['portkey-openai'].kind, 'openai-responses');

    assert.deepStrictEqual(byRoute['anthropic-row'].agents, ['claude']);
    assert.equal(byRoute['anthropic-row'].kind, 'anthropic-messages');

    assert.ok(byRoute['pk-gateway'], 'unroutable row must still be listed, never filtered out');
    assert.deepStrictEqual(byRoute['pk-gateway'].agents, []);
    assert.equal(byRoute['pk-gateway'].kind, 'unroutable');
    assert.equal(byRoute['pk-gateway'].note, 'not routable: gateway_credential_row');

    const builtIn = byRoute['anthropic-oauth'];
    assert.deepStrictEqual(builtIn.agents, ['claude']);
    assert.deepStrictEqual(builtIn.upstream_apis, ['anthropic-messages']);
  });

  // Policy is stored per MAKER type, never per the
  // connector/provider TYPE of whichever row happens to be encountered
  // first. Two synthetic fixture rows for the SAME identity (zai/glm-5.2) -- one a
  // direct z.ai row, one a Portkey-fronted row registered under provider
  // TYPE 'modal' -- seeded in an order (Portkey row first) that would have
  // tripped the old bug (policyByMaker.zai getting set from
  // getProviderRoutePolicy('modal') instead of getProviderRoutePolicy('zai')).
  // With zai's OWN policy set to 'direct' and modal's set to 'portkey', the
  // resolved route must be the direct z.ai row regardless of seed order.
  S.it('memda_list_worker_routes query resolution: policyByMaker keys off the identity MAKER, never the first-seen provider TYPE', async () => {
    // This describe block shares ONE real brain DB across every `it` (see
    // this file's top-level setup()/teardown()) -- these rows and policies
    // MUST be torn down in `finally`, or a later test's own "glm 5.2"-shaped
    // phrase (stubbed via responsePlan, expecting the identity tier to be
    // inert) would start hitting the real identity rows this test seeds.
    const { rebuildIdentityMap } = require('../../../llm/model-identity');
    try {
      S.brain.upsertModelProvider({
        id: 'f2-zai-gateway', name: 'Z.AI via Portkey', type: 'modal',
        baseUrl: 'https://api.portkey.ai/v1', enabled: true,
      });
      S.brain.upsertModelRegistryEntry({
        id: 'f2-zai-gateway:glm-5.2', providerId: 'f2-zai-gateway', modelId: 'glm-5.2',
        displayName: 'GLM 5.2 (Portkey)', enabled: true,
      });
      S.brain.upsertModelProvider({
        id: 'f2-zai-direct', name: 'Z.AI Direct', type: 'zai',
        baseUrl: 'https://api.z.ai/v1', enabled: true,
      });
      S.brain.upsertModelRegistryEntry({
        id: 'f2-zai-direct:glm-5.2', providerId: 'f2-zai-direct', modelId: 'glm-5.2',
        displayName: 'GLM 5.2 (Direct)', enabled: true,
      });
      rebuildIdentityMap(S.brain);
      S.brain.setProviderRoutePolicy({ type: 'zai', policy: 'direct' });
      S.brain.setProviderRoutePolicy({ type: 'modal', policy: 'portkey' });

      S.responsePlan = {
        'GET /api/models/providers': { status: 200, body: { providers: [] } },
        'GET /api/models/registry': { status: 200, body: { models: [] } },
      };
      const result = await S.executeTool('memda_list_worker_routes', { query: 'glm 5.2', agent: 'codex' });
      assert.equal(result.resolution.ok, true, JSON.stringify(result.resolution));
      assert.equal(result.resolution.matched_by, 'identity');
      assert.equal(result.resolution.route, 'f2-zai-direct', 'zai\'s own "direct" policy must win, not modal\'s "portkey"');
    } finally {
      S.brain.deleteModelRegistryEntry('f2-zai-gateway:glm-5.2');
      S.brain.deleteModelRegistryEntry('f2-zai-direct:glm-5.2');
      S.brain.deleteModelProvider('f2-zai-gateway');
      S.brain.deleteModelProvider('f2-zai-direct');
      S.brain.setProviderRoutePolicy({ type: 'zai', policy: 'auto' });
      S.brain.setProviderRoutePolicy({ type: 'modal', policy: 'auto' });
      rebuildIdentityMap(S.brain);
    }
  });

  // The identity ctx built by
  // buildIdentityResolutionCtx supplies the circuit lookup with BOTH the provider id and
  // the provider type, and hasCredentialFor from key presence.
  S.it('memda_list_worker_routes query resolution: a circuit keyed by provider TYPE fails auto over to the gateway; a keyless route ranks last', async () => {
    const { rebuildIdentityMap } = require('../../../llm/model-identity');
    const CIRCUIT_KEY = 'provider_model_circuit_breakers';
    const savedCircuits = S.brain.getKv(CIRCUIT_KEY);
    const seed = (id, name, type, baseUrl, apiKeyEncrypted) => {
      S.brain.upsertModelProvider({ id, name, type, baseUrl, apiKeyEncrypted, enabled: true });
      S.brain.upsertModelRegistryEntry({ id: `${id}:glm-5.2`, providerId: id, modelId: 'glm-5.2', displayName: 'GLM 5.2', enabled: true });
    };
    const ids = ['wp6-zai-direct', 'wp6-zai-gateway', 'wp6-zai-keyless', 'wp6-zai-keyed'];
    S.responsePlan = baseRoutesPlan();
    const resolve = () => S.executeTool('memda_list_worker_routes', { query: 'glm 5.2', agent: 'codex' });
    try {
      seed('wp6-zai-direct', 'Zai Direct', 'zai', 'https://api.z.ai/v1', 'k-direct');
      seed('wp6-zai-gateway', 'Zai Gateway', 'modal', 'https://api.portkey.ai/v1', 'k-gateway');
      rebuildIdentityMap(S.brain);
      S.brain.setProviderRoutePolicy({ type: 'zai', policy: 'auto' });
      assert.equal((await resolve()).resolution.route, 'wp6-zai-direct', 'closed circuit: direct wins');
      // The circuit is keyed by provider TYPE ('zai'), as the listing annotation reads it.
      S.brain.setKv(CIRCUIT_KEY, JSON.stringify({ 'zai:glm-5.2': {
        provider: 'zai', model: 'glm-5.2', state: 'open', reason: 'immediate_failure', events: [], failures: 5, total: 5,
        error_rate: 1, threshold: 0.5, min_calls: 4, min_failures: 2, window_ms: 7200000, opened_at: new Date().toISOString(),
        trigger: 'immediate_failure', recovery_successes_required: 2, recovery_successes: 0,
      } }));
      const failover = (await resolve()).resolution;
      assert.equal(failover.route, 'wp6-zai-gateway');
      assert.match(JSON.stringify(failover), /auto-failover-from:wp6-zai-direct/);
      // Drop the direct/gateway pair; of two direct rows only the keyed one is chosen.
      S.brain.setKv(CIRCUIT_KEY, '{}');
      S.brain.deleteModelRegistryEntry('wp6-zai-direct:glm-5.2'); S.brain.deleteModelProvider('wp6-zai-direct');
      S.brain.deleteModelRegistryEntry('wp6-zai-gateway:glm-5.2'); S.brain.deleteModelProvider('wp6-zai-gateway');
      seed('wp6-zai-keyless', 'A Keyless', 'zai', 'https://api.z.ai/v1', null);
      seed('wp6-zai-keyed', 'Z Keyed', 'zai', 'https://api.z.ai/v1', 'k-keyed');
      rebuildIdentityMap(S.brain);
      assert.equal((await resolve()).resolution.route, 'wp6-zai-keyed', 'keyless route sorts below the keyed one despite its earlier name');
    } finally {
      for (const id of ids) { S.brain.deleteModelRegistryEntry(`${id}:glm-5.2`); S.brain.deleteModelProvider(id); }
      S.brain.setKv(CIRCUIT_KEY, savedCircuits || '{}');
      rebuildIdentityMap(S.brain);
    }
  });

  S.it('memda_list_worker_routes query resolution excludes quota-held identity routes with unknown and known retry times', async () => {
    const { rebuildIdentityMap } = require('../../../llm/model-identity');
    const id = 'wp6-quota-held-zai';
    try {
      S.brain.upsertModelProvider({ id, name: 'Quota Held Z.AI', type: 'zai', baseUrl: 'https://api.z.ai/v1', apiKeyEncrypted: 'k-held', enabled: true });
      S.brain.upsertModelRegistryEntry({ id: `${id}:glm-5.2`, providerId: id, modelId: 'glm-5.2', displayName: 'GLM 5.2', enabled: true });
      rebuildIdentityMap(S.brain);
      S.responsePlan = {
        ...baseRoutesPlan(),
        'GET /api/sessions/delegate/admission': { status: 200, body: {
          [id]: { recent_throttles: 0, quota_held: true, throttled_until: null, reason: 'quota_held' },
        } },
      };
      const result = await S.executeTool('memda_list_worker_routes', { query: 'glm 5.2', agent: 'codex' });
      assert.equal(result.resolution.ok, false, JSON.stringify(result.resolution));
      assert.equal(result.resolution.code, 'route_unavailable');
      assert.deepEqual(result.resolution.excluded.map((entry) => [entry.reason, entry.retry_after_ms]), [['quota_held', null]]);

      const resetAt = new Date(Date.now() + 120_000).toISOString();
      S.responsePlan['GET /api/sessions/delegate/admission'] = { status: 200, body: {
        [id]: { recent_throttles: 1, quota_held: true, throttled_until: resetAt, reason: 'provider_retry_after' },
      } };
      S.ctmContextClient.resetApiState();
      const knownQuotaHold = (await S.executeTool('memda_list_worker_routes', { query: 'glm 5.2', agent: 'codex' })).resolution;
      assert.equal(knownQuotaHold.code, 'route_unavailable');
      assert.equal(knownQuotaHold.excluded[0].reason, 'provider_retry_after');
      assert.ok(knownQuotaHold.excluded[0].retry_after_ms > 0, JSON.stringify(knownQuotaHold));
    } finally {
      S.brain.deleteModelRegistryEntry(`${id}:glm-5.2`);
      S.brain.deleteModelProvider(id);
      rebuildIdentityMap(S.brain);
    }
  });

  S.it('identity ctx survives a brainApi without listKeyedProviderIds: the identity tier still resolves', async () => {
    const { rebuildIdentityMap } = require('../../../llm/model-identity');
    const original = S.brain.listKeyedProviderIds;
    try {
      S.brain.upsertModelProvider({ id: 'wp6-f1-zai', name: 'Zai', type: 'zai', baseUrl: 'https://api.z.ai/v1', enabled: true });
      S.brain.upsertModelRegistryEntry({ id: 'wp6-f1-zai:glm-5.2', providerId: 'wp6-f1-zai', modelId: 'glm-5.2', displayName: 'GLM 5.2', enabled: true });
      rebuildIdentityMap(S.brain);
      S.responsePlan = baseRoutesPlan();
      S.brain.listKeyedProviderIds = undefined;
      const result = await S.executeTool('memda_list_worker_routes', { query: 'glm 5.2', agent: 'codex' });
      assert.equal(result.resolution.matched_by, 'identity', JSON.stringify(result.resolution));
      assert.equal(result.resolution.route, 'wp6-f1-zai');
    } finally {
      S.brain.listKeyedProviderIds = original;
      S.brain.deleteModelRegistryEntry('wp6-f1-zai:glm-5.2');
      S.brain.deleteModelProvider('wp6-f1-zai');
      rebuildIdentityMap(S.brain);
    }
  });
}
exports.setup = setup;
exports.teardown = teardown;
exports.runToolAfterBrainClose = runToolAfterBrainClose;
exports.pagedWorkerBody = pagedWorkerBody;
exports.respond = respond;
exports.storeDelegatePref = storeDelegatePref;
exports.useBuiltInRoutedDefault = useBuiltInRoutedDefault;
exports.nativeAnswer = nativeAnswer;
exports.baseRoutesPlan = baseRoutesPlan;
exports.twoRoutesSharedModelPlan = twoRoutesSharedModelPlan;
exports.installDelegatedWorkerFixture = installDelegatedWorkerFixture;
exports.stubServerBindTests = stubServerBindTests;
exports.delegatedWorkerRouteListingTests = delegatedWorkerRouteListingTests;
