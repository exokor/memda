'use strict';

// @test-inputs: ../http/auth.js ../http/api-utils.js ../../shared/request-provenance.js ../server.js ../server/

delete process.env.CTM_PROCESS_ROLE;

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');
const auth = require('../http/auth');
const apiUtils = require('../http/api-utils');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');
const { waitFor } = require('../../../tools/wait-for');

// Deleted `lib/task-run-now.js` along with the three legacy
// `/api/memda/tasks/:id/{stop,run-now,logs}` routes it served, so the
// `run-now admission contract` describe block that pinned `startTaskRunNow` is
// deleted rather than stubbed. The same contract now lives on the jobs route:
// tests-integration/jobs-api.test.js pins `startRunNow()` — the `jobs.runNow` op
// with `{ heavy: true, criticality: 'interactive' }`, a 202 with the run id, and
// the 200 `deferred: true` governor refusal — and
// tests/runtime-worker-criticality-coverage.test.js keeps http/jobs-api.js in its
// dispatch inventory.

// Never Math.random()/probe-then-release a port. The number comes from the
// scheduler lease this file owns (see tests/helpers/reserved-ports.js), and is
// resolved inside before() because the lease API is async.
let TEST_PORT = 0;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-server-test-'));

// An ACTUAL routed mutation endpoint — the real server's own
// `/api/models/*` route, dispatched by the real router through the real
// api-utils body reader, with only the terminal handler injected through
// startServer()'s EXISTING proxyModelAdminApi seam. That makes "the guard runs
// before the body/handler/state effect" an assertion about a real routed
// mutation instead of an invented unknown route.
const MUTATION_PATH = '/api/models/fixture-mutation';
const mutationObserved = { calls: 0, body: null, origin: null, method: null };

function injectedModelAdminMutation(req, res, url) {
  mutationObserved.calls += 1;
  mutationObserved.origin = String(req.headers.origin || '');
  mutationObserved.method = req.method;
  return apiUtils.readBody(req).then((parsed) => {
    mutationObserved.body = parsed;
    apiUtils.jsonResponse(res, { ok: true, path: url.pathname, method: req.method }, 200);
    return true;
  });
}

function mutationState() {
  return { calls: mutationObserved.calls, body: mutationObserved.body, origin: mutationObserved.origin, method: mutationObserved.method };
}

function resetMutationState() {
  mutationObserved.calls = 0;
  mutationObserved.body = null;
  mutationObserved.origin = null;
  mutationObserved.method = null;
}

const origEnv = {};
let server;
let brain;
let readDb;
let brainReadPool;

function request(urlPath, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: options.port || TEST_PORT,
      path: urlPath,
      method: options.method || 'GET',
      headers: options.headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body, json });
      });
    });
    req.on('error', reject);
    if (options.body) req.write(JSON.stringify(options.body));
    req.end();
  });
}

// Gate test: walk the telemetry route
// table against a REAL listener as a remote, token-less caller. The list is the table itself
// (http/telemetry-api.js TELEMETRY_ROUTES), never a hand-written one, and every `p === '/api/...'`
// literal in the handler must be a row of it -- so a route added without a row fails here. Public
// rows (and the collector's feedback submit and health) must never be 401 at the outer gate;
// secret/admin rows must be 401 without the key and pass with it. Both spellings (/api/memda/...
// aliases included) are walked.
async function walkTelemetryRouteTable(send, { secret }) {
  const { TELEMETRY_ROUTES, INGEST_PATH_ALIASES } = require('../http/telemetry-api');
  const source = fs.readFileSync(require.resolve('../http/telemetry-api'), 'utf8');
  const literals = [...new Set([...source.matchAll(/p === '(\/api\/[^']+)'/g)].map((match) => match[1]))];
  assert.deepStrictEqual(literals.sort(), TELEMETRY_ROUTES.map((route) => route.path).sort(),
    'every route literal in the telemetry handler is a row of TELEMETRY_ROUTES');
  const spellings = (canonicalPath) => {
    const pair = INGEST_PATH_ALIASES.find(([, canonical]) => (canonical.endsWith('/') ? canonicalPath.startsWith(canonical) : canonicalPath === canonical));
    return pair ? [canonicalPath, pair[0] + canonicalPath.slice(pair[1].length)] : [canonicalPath];
  };
  const remote = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.21' };
  const feedbackSubmit = INGEST_PATH_ALIASES.find(([alias]) => !alias.endsWith('/'))[1];
  const health = [...auth.PUBLIC_ROUTES].find((route) => route.endsWith('/health'));
  const rows = [
    ...TELEMETRY_ROUTES,
    { method: 'POST', path: feedbackSubmit, access: 'public' },
    { method: 'GET', path: health, access: 'public' },
  ];
  const walked = [];
  for (const route of rows) {
    for (const pathname of spellings(route.path)) {
      const body = route.method === 'POST' ? {} : undefined;
      const bare = await send(pathname, { method: route.method, headers: remote, body });
      if (route.access === 'public') {
        assert.notStrictEqual(bare.status, 401, `${route.method} ${pathname} is public: ${bare.body}`);
      } else {
        assert.strictEqual(bare.status, 401, `${route.method} ${pathname} without the key: ${bare.body}`);
        const keyed = await send(`${pathname}?key=${encodeURIComponent(secret)}`, { method: route.method, headers: remote, body });
        assert.strictEqual(keyed.status, 200, `${route.method} ${pathname} with the key: ${keyed.body}`);
      }
      walked.push(`${route.method} ${pathname}`);
    }
  }
  return walked;
}

describe('MEMDA HTTP Server', () => {
  before(async () => {
    TEST_PORT = await pickPortNumber();
    // Set env vars inside before() to avoid contaminating other tests
    origEnv.MEMDA_PORT = process.env.MEMDA_PORT;
    origEnv.MEMDA_HOST = process.env.MEMDA_HOST;
    origEnv.MEMDA_DATA_DIR = process.env.MEMDA_DATA_DIR;
    origEnv.MEMDA_API_TOKEN = process.env.MEMDA_API_TOKEN;
    origEnv.MEMDA_MCP_AUTO_CONFIG = process.env.MEMDA_MCP_AUTO_CONFIG;
    process.env.MEMDA_PORT = String(TEST_PORT);
    process.env.MEMDA_HOST = '127.0.0.1';
    process.env.MEMDA_DATA_DIR = tmpDir;
    process.env.MEMDA_API_TOKEN = 'server-turn-result-token';
    process.env.MEMDA_MCP_AUTO_CONFIG = '0';

    brain = require('../brain');
    const { _setReadDb, _setBrain } = require('../api-memda');

    try { brain.closeDb(); } catch {}
    brain.initDb(path.join(tmpDir, 'test-brain.db'));
    _setBrain(brain);

    // Open a read-only connection for api-memda
    const Database = require('better-sqlite3');
    readDb = new Database(path.join(tmpDir, 'test-brain.db'), { readonly: true });
    _setReadDb(readDb);

    const { BrainReadPoolClient, getSharedBrainReadPoolClient, setSharedBrainReadPoolClient } = require('../lib/brain-read-pool-client');
    const { getApiSnapshot, startApiSnapshotPublisher } = require('../lib/api-snapshot-store');
    brainReadPool = new BrainReadPoolClient({ dbPath: path.join(tmpDir, 'test-brain.db'), size: 2 });
    await brainReadPool.start();
    setSharedBrainReadPoolClient(brainReadPool);
    await startApiSnapshotPublisher(brainReadPool, { intervalMs: 60000 });

    const { startServer } = require('../server');
    server = startServer({ proxyModelAdminApi: injectedModelAdminMutation });

    // Wait for server to be listening
    await server.ready;
    assert.strictEqual(getSharedBrainReadPoolClient(), brainReadPool);
    assert.ok(getApiSnapshot().value?.brain);
  });

  after(async () => {
    if (server) server.close();
    // The isolated telemetry process (lib/telemetry-process-client.js) holds an
    // open IPC channel when anything has been delegated to it, so it must be
    // retired BEFORE the temp dir is removed and the env is restored — otherwise
    // the test process exits with a live owned child/pipe and the run hangs after
    // its last assertion. Closing a never-started client is a harmless no-op.
    try {
      await require('../lib/telemetry-process-client').getTelemetryProcessClient().close();
    } catch (error) {
      throw new Error(`telemetry process client did not close cleanly: ${error && error.message}`);
    }
    try { require('../lib/api-snapshot-store').stopApiSnapshotPublisher(); } catch {}
    if (brainReadPool) await brainReadPool.close();
    if (readDb) { try { readDb.close(); } catch {} }
    brain.closeDb();
    // Restore env
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    // Cleanup temp dir
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('GET /api/memda/health returns {status: "ok"}', async () => {
    const res = await request('/api/memda/health');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.status, 'ok');
    assert.strictEqual(res.json.version, '0.1.0');
    assert.strictEqual(typeof res.json.uptime, 'number');
    assert.ok(res.json.runtime);
    assert.ok(res.json.brain_writer);
    assert.ok(Buffer.byteLength(res.body) < 16 * 1024, 'health response stays cheap enough for 20Hz probes');
    assert.deepStrictEqual(res.json.runtime.operations, []);
    if (res.json.scheduler?.jobs) assert.deepStrictEqual(res.json.scheduler.jobs, []);
    assert.strictEqual('caches' in res.json.memory_inventory, false);
    assert.ok(res.json.api_snapshot, res.body);
    assert.match(res.json.mcp.contract_hash, /^[a-f0-9]{16}$/);
    assert.ok(res.json.mcp.tool_count > 0);
    assert.equal(res.json.mcp.daemon_ready, true);
    assert.equal(typeof res.json.mcp.http_handler_rejections, 'number');
    assert.equal(typeof res.json.mcp.unfinished_responses, 'number');
    assert.equal(typeof res.json.mcp.tripwire_violations.total, 'number');
    assert.strictEqual('value' in res.json.api_snapshot, false);
    assert.deepStrictEqual(res.json.probe_errors, {});

    const second = await request('/api/memda/health');
    const foreground = require('../lib/foreground-contract').getForegroundContract().snapshot();
    assert.equal(second.json.mcp.tripwire_violations.total, 0,
      `health probe performed foreground sync I/O: ${JSON.stringify(foreground.violations)}`);
  });

  it('requires bearer auth for durable coding turn results on loopback', async () => {
    const turnResults = require('../coding/turn-result-store');
    turnResults._resetForTest({ enabled: true, dataDir: tmpDir });
    await turnResults.storeTurnResult('server-refetch-run', { reply: 'from durable journal' });

    const unauthorized = await request('/api/memda/coding/turn-result/server-refetch-run');
    assert.equal(unauthorized.status, 401);
    const authorized = await request('/api/memda/coding/turn-result/server-refetch-run', {
      headers: { authorization: 'Bearer server-turn-result-token' },
    });
    assert.equal(authorized.status, 200);
    assert.deepEqual(authorized.json, { data: { reply: 'from durable journal' } });
  });

  it('GET /healthz returns a cheap liveness/readiness shape', async () => {
    const res = await request('/healthz');
    assert.strictEqual(res.status, 200, res.body);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(typeof res.json.pid, 'number');
    assert.strictEqual(typeof res.json.uptime_s, 'number');
    assert.ok('heartbeat_ms_ago' in res.json.liveness);
    // No agent.js main loop is running in this test process, so the
    // heartbeat file was never touched — this must resolve to null, not throw.
    assert.strictEqual(res.json.liveness.heartbeat_ms_ago, null);
    assert.strictEqual(res.json.readiness.mcp, true);
    assert.strictEqual(typeof res.json.readiness.budget, 'boolean');
    assert.strictEqual(typeof res.json.readiness.scheduler_recent_tick, 'boolean');
    // Note: zombie_suspect must resolve to a boolean even with no
    // Scheduler.getInstance() registered in this test process.
    assert.strictEqual(typeof res.json.readiness.zombie_suspect, 'boolean');
    assert.strictEqual(res.json.readiness.zombie_suspect, false);
    assert.ok(['off', 'report', 'throw'].includes(res.json.contract_mode));
    // The golden-four signals — wal-checkpoint hasn't run yet in this test
    // process (startDelayMs gates it), so `wal` must resolve to null rather
    // than throw; jobs_stale must resolve to a zeroed shape with no
    // Scheduler.getInstance() registered in this test process.
    assert.strictEqual(res.json.wal, null);
    assert.deepStrictEqual(res.json.jobs_stale, { count: 0, worst: null, names: [] });
    assert.equal(typeof res.json.governor.level, 'string');
    assert.equal(typeof res.json.governor.reason, 'string');
    assert.equal(typeof res.json.governor.since_ms, 'number');
    assert.equal(typeof res.json.governor.rejected_by_class.background, 'number');
    assert.ok(Buffer.byteLength(res.body) < 4 * 1024, '/healthz must stay cheap enough for frequent liveness probes');

    const foreground = require('../lib/foreground-contract').getForegroundContract().snapshot();
    assert.equal(foreground.violation_recorded, 0,
      `/healthz performed foreground sync I/O: ${JSON.stringify(foreground.violations)}`);
  });

  it('GET /healthz reflects hard governor pressure without querying a worker', async () => {
    const governorModule = require('../lib/resource-governor');
    governorModule.resetResourceGovernorForTests();
    governorModule.getResourceGovernor({
      pressureProvider: () => ({ rssBytes: 100 }),
      hostPressureProvider: () => ({ level: 'hard', sampledAt: Date.now() }),
      logger: { warn() {} },
    });
    try {
      const res = await request('/healthz');
      assert.strictEqual(res.status, 200, res.body);
      assert.equal(res.json.governor.level, 'hard');
      assert.equal(res.json.governor.reason, 'host-hard');
    } finally {
      governorModule.resetResourceGovernorForTests();
    }
  });

  it('GET /healthz exposes a null foreground_ledger_error when the ledger is healthy', async () => {
    const res = await request('/healthz');
    assert.strictEqual(res.status, 200, res.body);
    assert.ok('foreground_ledger_error' in res.json.readiness);
    // The test suite's default ledger is valid, so this must be null, not
    // merely falsy/undefined — CTM's supervisor treats absence-of-key and an
    // empty string the same, but this asserts the field is always present.
    assert.strictEqual(res.json.readiness.foreground_ledger_error, null);
  });

  it('GET /healthz surfaces a ledger fail-open reason once one is recorded', async () => {
    // startServer() (in before() above) already captured a live reference to
    // the shared ForegroundContract singleton via bootstrapHttpRouteHandlers()
    // — resetting/reconstructing the singleton here wouldn't reach it. Drive
    // the exact field snapshot()/{}healthz read (`_ledgerError`, set by the
    // constructor's invalid/expired-entry path — see
    // lib/foreground-contract.js) directly on that same live instance, then
    // restore it, to verify the /healthz plumbing without needing a second
    // server instance.
    const { getForegroundContract } = require('../lib/foreground-contract');
    const contract = getForegroundContract();
    const original = contract._ledgerError;
    contract._ledgerError = 'exemptions[0].expires is expired (test fixture)';
    try {
      const res = await request('/healthz');
      assert.strictEqual(res.status, 200, res.body);
      assert.match(res.json.readiness.foreground_ledger_error, /expired/);
    } finally {
      contract._ledgerError = original;
    }
  });

  it('GET /healthz surfaces the golden-four wal_bytes + jobs_stale signals once measured', async () => {
    const walCheckpointGuard = require('../lib/wal-checkpoint-guard');
    const { Scheduler } = require('../lib/scheduler');
    walCheckpointGuard.setLastMeasurement({ walBytes: 300 * 1024 * 1024, alarmBytes: 268435456, overThreshold: true, measuredAtMs: Date.now() });
    const priorInstance = Scheduler.getInstance();
    Scheduler.setInstance({ getLastTickAt: () => ({ atMs: Date.now(), ageMs: 0 }), getZombieStatus: () => ({ suspect: false }), getJobsStaleness: () => ({ count: 1, worst: { name: 'wal-checkpoint', age_ms: 9000, threshold_ms: 3000 } }) });
    try {
      const res = await request('/healthz');
      assert.strictEqual(res.status, 200, res.body);
      assert.strictEqual(res.json.wal.bytes, 300 * 1024 * 1024);
      assert.strictEqual(res.json.wal.overThreshold, true);
      assert.deepStrictEqual(res.json.jobs_stale, { count: 1, worst: { name: 'wal-checkpoint', age_ms: 9000, threshold_ms: 3000 } });
    } finally {
      walCheckpointGuard._resetLastMeasurementForTests();
      Scheduler.setInstance(priorInstance || null);
    }
  });

  it('GET /healthz works with no brain DB open (stubbed budget)', async () => {
    const { getSqliteConnectionBudgetStatus } = require('../lib/sqlite-connection-budget');
    // Sanity: the budget status function itself never requires an open brain
    // DB — it defensively no-ops each probe and reports 0 for that role.
    const budget = getSqliteConnectionBudgetStatus();
    assert.strictEqual(typeof budget.available, 'number');

    const res = await request('/healthz');
    assert.strictEqual(res.status, 200, res.body);
    assert.strictEqual(res.json.ok, true);
  });

  it('GET /api/memda/status returns enriched status', async () => {
    const res = await request('/api/memda/status');
    assert.strictEqual(res.status, 200, res.body);
    assert.ok(res.json.data);
    assert.strictEqual(res.json.data.version, '0.1.0');
    assert.strictEqual(typeof res.json.data.uptime, 'number');
    assert.ok(res.json.data.stats);
    assert.ok('loop_health' in res.json.data);
    assert.ok('adapters' in res.json.data);
    assert.ok('runtime' in res.json.data);
    assert.ok('brain_writer' in res.json.data);
    assert.strictEqual(typeof res.json.data.diagnostics.context_validation.clientContextRejected, 'number');
    assert.strictEqual(typeof res.json.data.diagnostics.context_validation.memda_pair_repairs.missing_result, 'number');
    assert.strictEqual(typeof res.json.data.diagnostics.context_validation.memda_pair_repairs.orphan_result, 'number');
    assert.strictEqual(typeof res.json.data.diagnostics.context_validation.memda_pair_repairs.interleaved, 'number');
    assert.strictEqual(typeof res.json.data.diagnostics.context_validation.memda_compaction_shrink_aborts, 'number');
    assert.strictEqual(typeof res.json.data.diagnostics.context_validation.memda_step_retries, 'number');
  });

  it('GET /api/memda/status records throwing probes instead of healthy defaults', async () => {
    const eventLoopMonitor = require('../lib/event-loop-monitor');
    const original = eventLoopMonitor.stats;
    eventLoopMonitor.stats = () => {
      const error = new Error('event-loop status failed');
      error.code = 'MEMDA_EVENT_LOOP_STATUS_FAILED';
      throw error;
    };
    try {
      const res = await request('/api/memda/status');
      assert.strictEqual(res.status, 200, res.body);
      assert.deepStrictEqual(res.json.data.event_loop, { enabled: false });
      assert.deepStrictEqual(res.json.data.probe_errors.event_loop, {
        code: 'MEMDA_EVENT_LOOP_STATUS_FAILED',
        message: 'event-loop status failed',
      });
    } finally {
      eventLoopMonitor.stats = original;
    }
  });

  it('GET /api/memda/status includes an early API snapshot probe failure in its 503 payload', async () => {
    const apiSnapshotStore = require('../lib/api-snapshot-store');
    const original = apiSnapshotStore.getApiSnapshot;
    apiSnapshotStore.getApiSnapshot = () => {
      const error = new Error('API snapshot read failed');
      error.code = 'MEMDA_API_SNAPSHOT_READ_FAILED';
      throw error;
    };
    try {
      const res = await request('/api/memda/status');
      assert.strictEqual(res.status, 503, res.body);
      assert.deepStrictEqual(res.json.probe_errors.api_snapshot, {
        code: 'MEMDA_API_SNAPSHOT_READ_FAILED',
        message: 'API snapshot read failed',
      });
    } finally {
      apiSnapshotStore.getApiSnapshot = original;
    }
  });

  it('GET /unknown returns 404', async () => {
    const res = await request('/unknown');
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.json.error, 'Not found');
  });

  it('rejects readiness instead of running without HTTP when the port is occupied', async () => {
    const { startServer } = require('../server');
    let bindFailure = null;
    const duplicate = startServer({
      maxRetries: 0,
      baseDelayMs: 1,
      onBindFailure: (err) => { bindFailure = err; },
    });

    await assert.rejects(duplicate.ready, { code: 'EADDRINUSE' });
    assert.strictEqual(bindFailure && bindFailure.code, 'EADDRINUSE');
    assert.strictEqual(duplicate.listening, false);
  });

  it('GET /api/memda/nonexistent returns 404 from API handler', async () => {
    const res = await request('/api/memda/nonexistent');
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.json.error, 'Not found');
  });

  it('OPTIONS request returns 204 with CORS headers', async () => {
    const res = await request('/api/memda/health', { method: 'OPTIONS' });
    assert.strictEqual(res.status, 204);
    assert.ok(res.headers['access-control-allow-origin']);
  });

  it('CORS echoes localhost origin for the configured CTM port', async () => {
    const oldCtmPort = process.env.CTM_PORT;
    const oldCtmOrigin = process.env.CTM_ORIGIN;
    process.env.CTM_PORT = '4271';
    delete process.env.CTM_ORIGIN;
    try {
      const origin = auth.getAllowedOrigin({ headers: { origin: 'http://localhost:4271' } });
      assert.strictEqual(origin, 'http://localhost:4271');
    } finally {
      if (oldCtmPort === undefined) delete process.env.CTM_PORT;
      else process.env.CTM_PORT = oldCtmPort;
      if (oldCtmOrigin === undefined) delete process.env.CTM_ORIGIN;
      else process.env.CTM_ORIGIN = oldCtmOrigin;
    }
  });

  it('auth helper rejects remote unauthenticated request to /api/memda/status', () => {
    const req = { socket: { remoteAddress: '203.0.113.10' }, headers: {} };
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/status', ''), false);
  });

  it('auth helper allows localhost request to /api/memda/status', () => {
    const req = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/status', ''), true);
  });

  it('auth helper requires bearer token for remote /api/memda/status access', () => {
    const req = { socket: { remoteAddress: '203.0.113.10' }, headers: {} };
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/status', 'test-token'), false);
  });

  it('auth helper accepts bearer token for remote /api/memda/status access', () => {
    const req = {
      socket: { remoteAddress: '203.0.113.10' },
      headers: { authorization: 'Bearer test-token' },
    };
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/status', 'test-token'), true);
  });

  it('auth helper allows remote public ingress routes only', () => {
    const req = { socket: { remoteAddress: '203.0.113.10' }, headers: {} };
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/health', ''), true);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/webhook', ''), true);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/feedback/submit', ''), true);
    // The token mint: an install calls it before it holds any credential, so a 401 here would
    // mean no remote install could ever register.
    // (Spelled from the handler's own alias table.)
    const telemetryCanonical = require('../http/telemetry-api').INGEST_PATH_ALIASES
      .find(([, canonical]) => canonical.endsWith('/telemetry/'))[1];
    assert.strictEqual(auth.isAuthorizedRequest(req, `${telemetryCanonical}register`, ''), true);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/telemetry/ingest', ''), true);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/telemetry/summary', ''), true);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/telemetry/storage', ''), true);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/telemetry/cleanup', ''), true);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/telemetry/events', ''), true);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/telemetry/feedback', ''), true);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/skills/demo/trigger', ''), false);
    assert.strictEqual(auth.isAuthorizedRequest(req, '/api/memda/telemetry/delete', ''), false);

    // The renamed Memda ingest family is public HERE too. The alias fold lives in
    // api-memda.js, but this gate runs FIRST (server.js:192) on the RAW pathname, so a
    // remote, token-less client would be refused with 401 one layer above the alias
    // table. Pinned below
    // in the exact shape such a client has: a non-loopback socket peer, the hosted
    // Host, no bearer token, and an Origin that is absent or a valid complete origin
    // (a present-but-invalid Origin is a separate, already-pinned fail-closed refusal).
    const remoteReq = (pathname, headers = {}) => ({
      method: 'POST',
      url: pathname,
      headers: { host: 'telemetry.memda.sh', 'fly-client-ip': '203.0.113.20', ...headers },
      socket: { remoteAddress: '203.0.113.20' },
    });
    const authorized = (pathname, headers) => auth.isAuthorizedRequest(remoteReq(pathname, headers), pathname, '');

    // The alias family: token-less and remote, admitted (this was the 401).
    assert.strictEqual(authorized('/api/memda/telemetry/ingest'), true);
    assert.strictEqual(authorized('/api/memda/telemetry/register'), true);
    assert.strictEqual(authorized('/api/memda/feedback/submit'), true);
    // ...and equally with a valid Origin present (browser callers send one).
    assert.strictEqual(authorized('/api/memda/telemetry/ingest', { origin: 'https://telemetry.memda.sh' }), true);
    assert.strictEqual(authorized('/api/memda/feedback/submit', { origin: 'https://telemetry.memda.sh' }), true);

    // The canonical paths are UNCHANGED — the fold must not disturb them.
    assert.strictEqual(authorized('/api/memda/telemetry/ingest'), true);
    assert.strictEqual(authorized('/api/memda/feedback/submit'), true);

    // Nothing else widened: a non-ingest memda path is still refused for a remote,
    // token-less caller — never public, never authorized without local/bearer trust.
    // (No `/api/memda/health` case: in the exported build memda IS the brand, so that path is
    // the canonical public health probe, pinned above as `/api/memda/health`.)
    for (const pathname of [
      '/api/memda/feedback/ingest',
      '/api/memda/feedback/submit/x',
      '/api/memda/telemetry',
      '/api/memda/telemetryx/ingest',
    ]) {
      assert.strictEqual(auth.isPublicRoute(pathname), false, `${pathname} must not be a public route`);
      assert.strictEqual(authorized(pathname), false, `${pathname} must still require local/bearer auth`);
    }

    // Fail-closed behaviour is untouched: a present-but-invalid Origin is refused even on the alias.
    assert.strictEqual(authorized('/api/memda/telemetry/ingest', { origin: 'not-an-origin' }), false);
  });

  // --- The actual listener refuses a present-but-invalid Origin first ---

  const MALFORMED_ORIGINS = [
    'null',
    'http://127.0.0.1:1, https://evil.example.test',
    'http://127.0.0.1:1/m/',
    'http:localhost',
  ];

  // Pins the refusal and the self-diagnosing body together: the 403 keeps
  // its status AND names the cause — `hint: 'origin_invalid'`, the Origin value CLASS (never the
  // raw header) and the one-line explanation, whose direct URL names THIS listener's own port.
  // The exact pre-change `{ error: 'origin_not_allowed' }` bytes are pinned in
  // tests/internal-caller-proof.test.js; here the port is dynamic, so the expected body is built
  // per request rather than hard-coded.
  const originValueClass = (origin) => (origin === 'null' ? 'null' : 'malformed');
  const expectedOriginRefusal = (origin) => {
    const cls = originValueClass(origin);
    return {
      error: 'origin_not_allowed',
      hint: 'origin_invalid',
      origin: cls,
      message: `The browser sent an invalid Origin header (${cls}). Open CTM directly at http://localhost:${TEST_PORT}/ rather than through a proxy or sandboxed page.`,
    };
  };

  it('refuses a malformed Origin with 403 on public, private and OPTIONS requests, even with a valid bearer', async () => {
    const bearer = { authorization: 'Bearer server-turn-result-token' };
    for (const origin of MALFORMED_ORIGINS) {
      for (const [label, options] of [
        ['public health', { path: '/api/memda/health' }],
        ['liveness', { path: '/healthz' }],
        ['private status (with bearer)', { path: '/api/memda/status', headers: bearer }],
        ['OPTIONS', { path: '/api/memda/health', method: 'OPTIONS' }],
      ]) {
        const res = await request(options.path, { method: options.method, headers: { origin, ...(options.headers || {}) } });
        assert.strictEqual(res.status, 403, `${label} with origin ${JSON.stringify(origin)} must be refused`);
        assert.deepStrictEqual(res.json, expectedOriginRefusal(origin));
      }
    }
  });

  it('refuses a malformed Origin before the routed mutation handler and its body reader run', async () => {
    // A real routed mutation with a real body: the handler is reached only when
    // the request is authorized, and it records that the body was actually read.
    const body = { mutation: 'body-consumed', nested: { n: 1 } };
    resetMutationState();
    const untouched = mutationState();
    for (const origin of MALFORMED_ORIGINS) {
      const res = await request(MUTATION_PATH, {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'text/plain',
          authorization: 'Bearer server-turn-result-token',
        },
        body,
      });
      assert.strictEqual(res.status, 403, `origin ${JSON.stringify(origin)}`);
      assert.deepStrictEqual(res.json, expectedOriginRefusal(origin));
      // No handler call, no body consumption, no state change — even with a valid
      // bearer on a real mutation route.
      assert.deepStrictEqual(mutationState(), untouched, `origin ${JSON.stringify(origin)}: no handler/body/state effect`);
    }

    // Control: the SAME request with no Origin reaches the routed mutation handler
    // and its body reader for real.
    const control = await request(MUTATION_PATH, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body,
    });
    assert.strictEqual(control.status, 200, control.body);
    assert.deepStrictEqual(control.json, { ok: true, path: MUTATION_PATH, method: 'POST' });
    assert.deepStrictEqual(mutationState(), { calls: 1, body, origin: '', method: 'POST' });

    // ...and a VALID local Origin is still trusted (the guard is not a blanket
    // rejection of every browser-style request).
    resetMutationState();
    const local = await request(MUTATION_PATH, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${TEST_PORT}`, 'content-type': 'text/plain' },
      body,
    });
    assert.strictEqual(local.status, 200, local.body);
    assert.deepStrictEqual(mutationState(), { calls: 1, body, origin: `http://127.0.0.1:${TEST_PORT}`, method: 'POST' });
  });

  it('still answers publicly and privately when the Origin is absent or valid', async () => {
    const publicAbsent = await request('/api/memda/health');
    assert.strictEqual(publicAbsent.status, 200);
    const publicValid = await request('/api/memda/health', { headers: { origin: 'https://ctm.example.test' } });
    assert.strictEqual(publicValid.status, 200);

    // Valid remote Origin: the anonymous-local bypass must NOT apply, so the
    // exact bearer is what authorizes this private read.
    const remoteWithoutBearer = await request('/api/memda/status', { headers: { origin: 'https://ctm.example.test' } });
    assert.strictEqual(remoteWithoutBearer.status, 401);
    const remoteWithBearer = await request('/api/memda/status', {
      headers: { origin: 'https://ctm.example.test', authorization: 'Bearer server-turn-result-token' },
    });
    assert.strictEqual(remoteWithBearer.status, 200, remoteWithBearer.body);
    const remoteWrongBearer = await request('/api/memda/status', {
      headers: { origin: 'https://ctm.example.test', authorization: 'Bearer wrong-token' },
    });
    assert.strictEqual(remoteWrongBearer.status, 401);

    // OPTIONS keeps its CORS preflight answer for a local/absent Origin.
    const options = await request('/api/memda/health', { method: 'OPTIONS' });
    assert.strictEqual(options.status, 204);
  });

  // The end-to-end case the hosted app must serve. The request carries a forwarding marker, so
  // the loopback socket peer alone cannot grant
  // anonymous-local privilege (packages/shared/request-provenance vetoes on x-forwarded-for) — the shape a
  // real Memda client has when a proxy/tunnel terminates in front of the server. Authorization then
  // turns on the public-route decision alone, which is what the alias fix changed.
  it('serves POST /api/memda/telemetry/ingest over the real listener for a remote client', async () => {
    const oldTelemetryServer = process.env.MEMDA_TELEMETRY_SERVER;
    const oldTelemetrySecret = process.env.MEMDA_TELEMETRY_SECRET;
    const oldLegacyUnsigned = process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED;
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    // Set before the telemetry child (re)spawns below, so the child's env snapshot carries it.
    process.env.MEMDA_TELEMETRY_SECRET = 'server-test-telemetry-secret';
    // The collector role opts into legacy unsigned ingest (audit item 14: the OSS default is
    // reject). The child snapshots the parent env, so set it here, before the (re)spawn.
    process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED = '1';
    // server.js sets MEMDA_PROCESS_ROLE=memda-daemon at load, so the real listener
    // proxies every telemetry route to the telemetry child process — and that child
    // snapshots the parent env when it starts. Retire any client an earlier test
    // already started so the next request re-spawns it with
    // MEMDA_TELEMETRY_SERVER=1 in scope, which is how the hosted app boots.
    const telemetry = require('../lib/telemetry-process-client').getTelemetryProcessClient();
    const retiredPid = telemetry.getStatus().pid;
    await telemetry.close();
    // A retire only SENDS SIGTERM; the predecessor's exit lands later, asynchronously
    // (a late `Telemetry process exited (SIGTERM)` settles only its own requests, so it
    // cannot be mistaken for the successor's). The request
    // below must spawn the SUCCESSOR, so wait on the predecessor's own exit, observed as
    // this process can see it — the child pid is gone from the OS — before issuing it.
    // A never-started client has no pid to observe, and close() on it is a no-op.
    if (retiredPid) {
      await waitFor(() => {
        try { process.kill(retiredPid, 0); return false; }
        catch { /* expected: ESRCH once the retired telemetry child has exited */ return true; }
      }, { label: `the retired telemetry child (pid ${retiredPid}) has exited` });
    }
    const forwarded = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.20' };
    const payload = (id) => ({
      id, machine: 'abc123abc123abcd', v: '9.9.9-test', os: 'test-os', node: 'v99.0.0',
      events: [{ e: 'startup', m: {}, t: Date.now() }],
    });
    try {
      const alias = await request('/api/memda/telemetry/ingest', { method: 'POST', headers: forwarded, body: payload('install-memda-e2e') });
      assert.strictEqual(alias.status, 200, alias.body);
      assert.deepStrictEqual(alias.json, { ok: true, received: 1, auth: 'legacy' });

      // The canonical path is untouched by the alias fold.
      const canonical = await request('/api/memda/telemetry/ingest', { method: 'POST', headers: forwarded, body: payload('install-memda-e2e') });
      assert.strictEqual(canonical.status, 200, canonical.body);
      assert.deepStrictEqual(canonical.json, { ok: true, received: 1, auth: 'legacy' });

      // Nothing else widened: a non-ingest path in the ingest alias's own family is still refused for
      // a remote, token-less caller. The family comes from the app's alias table (its alias and
      // canonical spellings collapse to one another in a build that renames the brand), so the path
      // can never be the public health route the alias table's sibling entry names.
      const { INGEST_PATH_ALIASES } = require('../http/telemetry-api');
      const outside = await request(`${INGEST_PATH_ALIASES[0][0]}health`, { headers: { 'x-forwarded-for': '203.0.113.20' } });
      assert.strictEqual(outside.status, 401, outside.body);
      assert.deepStrictEqual(outside.json, { error: 'Unauthorized' });

      // Register (the token mint) passes the outer gate for a remote, token-less install on both
      // spellings and mints a token — a 401 here would leave every install unregistered.
      const telemetryPrefix = INGEST_PATH_ALIASES.find(([, canonical]) => canonical.endsWith('/telemetry/'));
      for (const prefix of [telemetryPrefix[1], telemetryPrefix[0]]) {
        const registered = await request(`${prefix}register`, {
          method: 'POST', headers: forwarded, body: { id: `install-register-${prefix.length}`, machine: 'abc123abc123abcd' },
        });
        assert.strictEqual(registered.status, 200, `${prefix}register: ${registered.body}`);
        assert.match(String(registered.json?.token || ''), /^[A-Za-z0-9_-]{40,}$/, registered.body);
      }

      // Summary and events stay behind MEMDA_TELEMETRY_SECRET: public at the outer gate, refused by
      // the handler without the right key, served with it.
      const canonicalTelemetry = telemetryPrefix[1];
      for (const route of ['summary', 'events']) {
        const missing = await request(`${canonicalTelemetry}${route}`, { headers: { 'x-forwarded-for': '203.0.113.20' } });
        assert.strictEqual(missing.status, 401, `${route} without key: ${missing.body}`);
        const wrong = await request(`${canonicalTelemetry}${route}?key=wrong`, { headers: { 'x-forwarded-for': '203.0.113.20' } });
        assert.strictEqual(wrong.status, 401, `${route} with a wrong key: ${wrong.body}`);
        const right = await request(`${canonicalTelemetry}${route}?key=server-test-telemetry-secret`, { headers: { 'x-forwarded-for': '203.0.113.20' } });
        assert.strictEqual(right.status, 200, `${route} with the key: ${right.body}`);
      }

      // The whole route table, through this real listener.
      const walked = await walkTelemetryRouteTable(request, { secret: 'server-test-telemetry-secret' });
      assert.ok(walked.length >= 16, walked.join('\n'));
    } finally {
      if (oldTelemetryServer === undefined) delete process.env.MEMDA_TELEMETRY_SERVER;
      else process.env.MEMDA_TELEMETRY_SERVER = oldTelemetryServer;
      if (oldTelemetrySecret === undefined) delete process.env.MEMDA_TELEMETRY_SECRET;
      else process.env.MEMDA_TELEMETRY_SECRET = oldTelemetrySecret;
      if (oldLegacyUnsigned === undefined) delete process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED;
      else process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED = oldLegacyUnsigned;
    }
  });
});

// The telemetry-only collector, packages/agent/bin/telemetry-server.js. The real binary
// boots on an OS-assigned port (MEMDA_PORT=0; it prints the bound address) over an EXISTING
// telemetry.db, and the same route walk runs against it.
describe('telemetry-only server (bin/telemetry-server.js)', () => {
  const { spawn, spawnSync } = require('node:child_process');
  const SERVER_BIN = require.resolve('../bin/telemetry-server');
  const SECRET = 'slim-server-test-secret';
  const slimEnv = (dataDir, extra = {}) => {
    // MEMDA_TELEMETRY_SERVER=1 is the collector role, which opts into legacy unsigned ingest
    // (audit item 14: the OSS default is reject). Pass extra to override it for the default-off case.
    const env = { ...process.env, MEMDA_DATA_DIR: dataDir, MEMDA_PORT: '0', MEMDA_HOST: '127.0.0.1', MEMDA_TELEMETRY_SECRET: SECRET, MEMDA_TELEMETRY_SERVER: '1', MEMDA_TELEMETRY_LEGACY_UNSIGNED: '1', ...extra };
    for (const key of ['MEMDA_API_TOKEN', 'MEMDA_TELEMETRY_CLEANUP_ENABLED', 'CTM_PROCESS_ROLE', 'NODE_OPTIONS']) {
      if (!(key in extra)) delete env[key];
    }
    return env;
  };
  const seededDataDir = () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slim-telemetry-'));
    const { _openTelemetryDb } = require('../lib/telemetry-db');
    const db = _openTelemetryDb(path.join(dataDir, 'telemetry.db'));
    db.prepare("INSERT INTO telemetry_events (install_id, version, os, node_version, event, meta, client_ts, ip) VALUES ('install-preexisting', '0.10.5', 'linux', 'v22', 'startup', '{}', 1, '')").run();
    db.close();
    return dataDir;
  };
  // The free-space guard reads the real volume's free space; a test box under 5% free would answer 507 to
  // every ingest. The guard itself is covered elsewhere, so the route walks run on a stubbed half-free volume.
  const roomyVolumePreload = (dataDir) => {
    const file = path.join(dataDir, 'roomy-volume-preload.js');
    fs.writeFileSync(file, "require('node:fs').statfsSync = () => ({ blocks: 1000, bavail: 500 });\n");
    return file;
  };

  it('serves the collector routes over an existing telemetry.db and passes the route walk', async () => {
    const dataDir = seededDataDir();
    const child = spawn(process.execPath, ['--require', roomyVolumePreload(dataDir), SERVER_BIN], { env: slimEnv(dataDir), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    try {
      await waitFor(() => /listening on [^\s]+:(\d+)/.test(output), { label: `the telemetry server prints its port (${output})` });
      const port = Number(output.match(/listening on [^\s]+:(\d+)/)[1]);
      const send = (urlPath, options = {}) => request(urlPath, { ...options, port });
      const health = await send([...auth.PUBLIC_ROUTES].find((route) => route.endsWith('/health')));
      assert.deepStrictEqual([health.status, health.json], [200, { status: 'ok' }]);

      const { TELEMETRY_ROUTES } = require('../http/telemetry-api');
      const pathOf = (suffix) => TELEMETRY_ROUTES.find((route) => route.path.endsWith(suffix)).path;
      const remote = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.30' };
      const registered = await send(pathOf('/register'), { method: 'POST', headers: remote, body: { install_id: 'install-slim-a' } });
      assert.strictEqual(registered.status, 200, registered.body);
      const event = (id) => ({ id, machine: 'abc123abc123abcd', v: '9.9.9-test', os: 'test-os', node: 'v99.0.0', events: [{ e: 'startup', m: {}, t: Date.now() }] });
      const signed = await send(pathOf('/ingest'), { method: 'POST', headers: { ...remote, authorization: `Bearer ${registered.json.token}` }, body: event('install-slim-a') });
      assert.deepStrictEqual([signed.status, signed.json], [200, { ok: true, received: 1 }]);
      const unsigned = await send(pathOf('/ingest'), { method: 'POST', headers: remote, body: event('install-slim-b') });
      // The collector opts into legacy unsigned ingest (MEMDA_TELEMETRY_LEGACY_UNSIGNED=1 in slimEnv);
      // the OSS default-reject path is covered in telemetry-install-token.test.js.
      assert.deepStrictEqual([unsigned.status, unsigned.json], [200, { ok: true, received: 1, auth: 'legacy' }]);
      const events = await send(`${pathOf('/events')}?key=${SECRET}&event=startup&limit=10`, { headers: remote });
      assert.strictEqual(events.status, 200, events.body);
      assert.ok(events.body.includes('install-preexisting'), 'the pre-existing row in the copied telemetry.db is served');

      // Anything outside the collector is not served -- and a non-public route is still gated.
      const outside = await send('/api/models', { headers: remote });
      assert.strictEqual(outside.status, 401, outside.body);

      await walkTelemetryRouteTable(send, { secret: SECRET });
    } finally {
      child.kill('SIGTERM');
      const { code } = await exited;
      assert.strictEqual(code, 0, `SIGTERM closes the server and its database cleanly: ${output}`);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('loads no brain, scheduler, workers, skills or embeddings module while serving', () => {
    const dataDir = seededDataDir();
    const script = `
      const server = require(${JSON.stringify(SERVER_BIN)});
      const instance = server.startTelemetryServer({ port: 0, cleanup: false, statfs: () => ({ blocks: 1000, bavail: 500 }) });
      instance.ready.then(async (address) => {
        const base = 'http://127.0.0.1:' + address.port;
        const routes = require(${JSON.stringify(require.resolve('../http/telemetry-api'))}).TELEMETRY_ROUTES;
        const at = (suffix) => base + routes.find((route) => route.path.endsWith(suffix)).path;
        const remote = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.31' };
        const body = JSON.stringify({ id: 'install-graph', machine: 'abc123abc123abcd', v: '1', os: 'x', node: 'v1', events: [{ e: 'startup', m: {}, t: 1 }] });
        const ingest = await fetch(at('/ingest'), { method: 'POST', headers: remote, body });
        const summary = await fetch(at('/summary') + '?key=${SECRET}', { headers: remote });
        const cleanup = await server.runCleanupInWorker({ dryRun: true });
        process.stdout.write(JSON.stringify({ ingest: ingest.status, summary: summary.status, dryRun: cleanup.dry_run, modules: Object.keys(require.cache) }));
        await instance.close();
      }).catch((error) => { console.error(error); process.exit(1); });`;
    const result = spawnSync(process.execPath, ['-e', script], { env: slimEnv(dataDir), encoding: 'utf8', timeout: 60000 });
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.strictEqual(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepStrictEqual([report.ingest, report.summary, report.dryRun], [200, 200, true], result.stdout.slice(0, 300));
    const memdaRoot = path.join(__dirname, '..') + path.sep;
    const heavy = report.modules
      .filter((file) => file.startsWith(memdaRoot))
      .map((file) => file.slice(memdaRoot.length))
      .filter((rel) => /^(brain|agent|api-memda|embeddings)(\.js$|[\\/])|^(scheduler|workers|skills|llm)[\\/]|(^|[\\/])scheduler\.js$/.test(rel));
    assert.deepStrictEqual(heavy, [], 'the collector require graph stays out of the agent');

    // Booted without MEMDA_TELEMETRY_SERVER=1 it would serve nothing: it refuses to start instead.
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slim-telemetry-'));
    const refused = spawnSync(process.execPath, [SERVER_BIN], { env: slimEnv(bare, { MEMDA_TELEMETRY_SERVER: '' }), encoding: 'utf8', timeout: 60000 });
    fs.rmSync(bare, { recursive: true, force: true });
    assert.strictEqual(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /MEMDA_TELEMETRY_SERVER=1 is required/);
  });

  it('answers 507 storage_full on ingest below 5% free and never writes', async () => {
    const { createRequestHandler, createStorageGuard, MIN_FREE_RATIO } = require('../bin/telemetry-server');
    assert.strictEqual(MIN_FREE_RATIO, 0.05);
    const volume = { blocks: 1000, bavail: 49 };
    let clock = 0;
    const guard = createStorageGuard({ statfs: () => volume, dataDir: tmpDir, ttlMs: 10, now: () => clock });
    assert.strictEqual(guard.isFull(), true, '4.9% free is full');
    volume.bavail = 50;
    assert.strictEqual(guard.isFull(), true, 'the probe is cached inside its TTL');
    clock = 11;
    assert.strictEqual(guard.isFull(), false, '5.0% free is not full');
    clock = 22;
    assert.strictEqual(createStorageGuard({ statfs: () => { throw new Error('EIO'); }, dataDir: tmpDir, log: { warn() {} } }).isFull(), false,
      'an unreadable volume is reported, not treated as full');

    const full = { isFull: () => true };
    const listener = http.createServer((req, res) => { createRequestHandler({ storageGuard: full })(req, res).catch((error) => { res.writeHead(500); res.end(error.message); }); });
    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
    try {
      const { TELEMETRY_ROUTES, INGEST_PATH_ALIASES } = require('../http/telemetry-api');
      const ingestPath = TELEMETRY_ROUTES.find((route) => route.path.endsWith('/ingest')).path;
      const telemetryAlias = INGEST_PATH_ALIASES.find(([alias]) => alias.endsWith('/telemetry/'));
      for (const pathname of [ingestPath, telemetryAlias[0] + ingestPath.slice(telemetryAlias[1].length)]) {
        const refused = await request(pathname, {
          method: 'POST', port: listener.address().port, headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.32' },
          body: { id: 'install-full', events: [{ e: 'startup', m: {}, t: 1 }] },
        });
        assert.deepStrictEqual([refused.status, refused.json], [507, { error: 'storage_full' }], pathname);
      }
    } finally {
      await new Promise((resolve) => listener.close(resolve));
    }
  });

  it('runs the daily cleanup dry-run unless MEMDA_TELEMETRY_CLEANUP_ENABLED=1', async () => {
    const { startCleanupTimer } = require('../bin/telemetry-server');
    const previous = process.env.MEMDA_TELEMETRY_CLEANUP_ENABLED;
    const quiet = { log() {}, warn() {}, error() {} };
    const runOnce = async (flag) => {
      if (flag === undefined) delete process.env.MEMDA_TELEMETRY_CLEANUP_ENABLED;
      else process.env.MEMDA_TELEMETRY_CLEANUP_ENABLED = flag;
      const calls = [];
      let timer;
      await new Promise((resolve) => {
        timer = startCleanupTimer({
          firstDelayMs: 1, intervalMs: 60000, statfs: () => ({ blocks: 100, bavail: 50 }), dataDir: tmpDir, log: quiet,
          runCleanup: async (options) => { calls.push(options); resolve(); return { changed: {} }; },
        });
      });
      timer.stop();
      return calls;
    };
    try {
      assert.deepStrictEqual(await runOnce(undefined), [{ dryRun: true, source: 'telemetry-server' }]);
      assert.deepStrictEqual(await runOnce('0'), [{ dryRun: true, source: 'telemetry-server' }]);
      assert.deepStrictEqual(await runOnce('1'), [{ dryRun: false, source: 'telemetry-server' }]);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_TELEMETRY_CLEANUP_ENABLED;
      else process.env.MEMDA_TELEMETRY_CLEANUP_ENABLED = previous;
    }
  });
});
