'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const permissionChecker = require('../tools/permission-checker');
const brain = require('../brain');
const {
  getApiSnapshot,
  refreshApiSnapshot,
  resetApiSnapshotForTests,
  startApiSnapshotPublisher,
} = require('../lib/api-snapshot-store');
const { waitFor } = require('../../../tools/wait-for');
const { handleRuntimeApi } = require('../http/runtime-api');
const { projectRuntimeStatus } = require('../http/runtime-status-projection');

afterEach(() => resetApiSnapshotForTests());

function statusResponse() {
  let status = null;
  let body = null;
  const handled = handleRuntimeApi(
    { method: 'GET' },
    { writeHead(code) { status = code; }, end(value) { body = JSON.parse(value); } },
    new URL('http://localhost/api/memda/status'),
  );
  return { handled, status, body };
}

test('API snapshots are immutable and expose publication age', async () => {
  await refreshApiSnapshot({
    async getApiStatusSnapshot() {
      return { stats: { memory_count: 12 } };
    },
  }, { configPath: '/does/not/exist' });

  const snapshot = getApiSnapshot();
  assert.equal(snapshot.degraded, false);
  assert.equal(snapshot.value.brain.stats.memory_count, 12);
  assert.equal(Object.isFrozen(snapshot.value), true);
  assert.equal(Object.isFrozen(snapshot.value.brain.stats), true);
  assert.ok(snapshot.age_ms >= 0);
});

test('API snapshots retain last-known data and mark refresh failure', async () => {
  await refreshApiSnapshot({ async getApiStatusSnapshot() { return { stats: { memory_count: 4 } }; } });
  await assert.rejects(refreshApiSnapshot({ async getApiStatusSnapshot() { throw new Error('reader down'); } }));

  const snapshot = getApiSnapshot();
  assert.equal(snapshot.value.brain.stats.memory_count, 4);
  assert.equal(snapshot.degraded, true);
  assert.match(snapshot.last_error.message, /reader down/);
});

test('API snapshot records each refresh outcome, latency and cumulative counters', async () => {
  const okClient = {
    async getApiStatusSnapshot() {
      return { stats: { memory_count: 1 } };
    },
  };

  await refreshApiSnapshot(okClient, { configPath: '/does/not/exist' });
  let snapshot = getApiSnapshot();
  assert.equal(snapshot.last_refresh.ok, true);
  assert.equal(snapshot.last_refresh.first, true);
  assert.equal(snapshot.last_refresh.code, null);
  assert.ok(Number.isFinite(snapshot.last_refresh.duration_ms));
  assert.ok(snapshot.last_refresh.duration_ms >= 0);
  assert.ok(snapshot.last_refresh.at);
  assert.deepEqual(snapshot.refreshes, { ok: 1, failed: 0, timed_out: 0 });

  await refreshApiSnapshot(okClient, { configPath: '/does/not/exist' });
  snapshot = getApiSnapshot();
  assert.equal(snapshot.last_refresh.first, false);
  assert.equal(snapshot.last_refresh.ok, true);
  assert.deepEqual(snapshot.refreshes, { ok: 2, failed: 0, timed_out: 0 });

  // The exposed fields are copies, not the module's live state.
  assert.notStrictEqual(snapshot.last_refresh, getApiSnapshot().last_refresh);
  assert.notStrictEqual(snapshot.refreshes, getApiSnapshot().refreshes);
});

test('API snapshot counts failed and timed-out refreshes and carries them in the compact form', async () => {
  const queryClient = {
    async getApiStatusSnapshot() {
      return { stats: { memory_count: 3 } };
    },
  };
  await refreshApiSnapshot(queryClient, { configPath: '/does/not/exist' });
  assert.deepEqual(getApiSnapshot().refreshes, { ok: 1, failed: 0, timed_out: 0 });

  await assert.rejects(refreshApiSnapshot({
    async getApiStatusSnapshot() {
      throw Object.assign(new Error('Brain query timed out: getApiStatusSnapshot'), {
        code: 'MEMDA_QUERY_TIMEOUT',
      });
    },
  }, { configPath: '/does/not/exist' }));

  let snapshot = getApiSnapshot();
  assert.equal(snapshot.last_refresh.ok, false);
  assert.equal(snapshot.last_refresh.first, false);
  assert.equal(snapshot.last_refresh.code, 'MEMDA_QUERY_TIMEOUT');
  assert.ok(snapshot.last_refresh.duration_ms >= 0);
  assert.deepEqual(snapshot.refreshes, { ok: 1, failed: 1, timed_out: 1 });

  const compact = getApiSnapshot({ compact: true });
  assert.deepEqual(compact.last_refresh, snapshot.last_refresh);
  assert.deepEqual(compact.refreshes, snapshot.refreshes);

  // A different failure code counts as failed but never as timed_out.
  await assert.rejects(refreshApiSnapshot({
    async getApiStatusSnapshot() {
      throw Object.assign(new Error('boom'), { code: 'E_READER_DOWN' });
    },
  }, { configPath: '/does/not/exist' }));
  snapshot = getApiSnapshot();
  assert.equal(snapshot.last_refresh.code, 'E_READER_DOWN');
  assert.deepEqual(snapshot.refreshes, { ok: 1, failed: 2, timed_out: 1 });
});

test('startApiSnapshotPublisher survives a timed-out first snapshot and recovers on the next interval', async () => {
  const calls = [];
  const queryClient = {
    async getApiStatusSnapshot(options) {
      calls.push(options);
      if (calls.length === 1) {
        throw Object.assign(new Error('Brain query timed out: getApiStatusSnapshot'), {
          code: 'MEMDA_QUERY_TIMEOUT',
        });
      }
      return { stats: { memory_count: 7 } };
    },
  };

  // The publisher must resolve even though its very first refresh rejected.
  const snapshot = await startApiSnapshotPublisher(queryClient, {
    intervalMs: 1000,
    configPath: '/does/not/exist',
  });
  assert.equal(snapshot.degraded, true);
  assert.equal(snapshot.last_error.code, 'MEMDA_QUERY_TIMEOUT');
  // The boot snapshot runs on the bulk lane, never the interactive slot 0.
  assert.equal(calls[0].heavy, true);

  // The wait ends on the published state, never on a deadline — the
  // publisher re-arms on its own production interval (`api-snapshot-store.js:102`,
  // intervalMs 1000 here) and the shared helper owns the hang guard.
  const recovered = await waitFor(() => {
    const value = getApiSnapshot();
    return value.degraded === false ? value : null;
  }, { intervalMs: 50, label: 'api snapshot recovery' });
  assert.equal(recovered.value.brain.stats.memory_count, 7);
});

test('compact API snapshot reports freshness without embedding the published value', async () => {
  await refreshApiSnapshot({ async getApiStatusSnapshot() { return { stats: { memory_count: 4 } }; } });
  const snapshot = getApiSnapshot({ compact: true });
  assert.equal(snapshot.degraded, false);
  assert.ok(snapshot.age_ms >= 0);
  assert.ok(snapshot.published_at);
  assert.equal('value' in snapshot, false);
});

test('API snapshot retains last-known-good data and degrades on malformed adapter JSON', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-api-snapshot-malformed-'));
  const configPath = path.join(dir, 'memda-config.json');
  fs.writeFileSync(configPath, JSON.stringify({ adapters: { slack: { enabled: true } } }));
  try {
    const queryClient = {
      async getApiStatusSnapshot() {
        return { stats: { memory_count: 8 } };
      },
    };
    await refreshApiSnapshot(queryClient, { configPath });
    const knownGood = getApiSnapshot().value;
    fs.writeFileSync(configPath, '{"adapters":');

    await assert.rejects(refreshApiSnapshot(queryClient, { configPath }), SyntaxError);
    const snapshot = getApiSnapshot();
    assert.strictEqual(snapshot.value, knownGood);
    assert.equal(snapshot.degraded, true);
    assert.match(snapshot.last_error.message, /JSON|position|Unexpected/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('API snapshot retains last-known-good data and degrades on adapter read errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-api-snapshot-io-'));
  const configPath = path.join(dir, 'memda-config.json');
  fs.writeFileSync(configPath, JSON.stringify({ adapters: { slack: { enabled: true } } }));
  const originalReadFile = fsPromises.readFile;
  try {
    const queryClient = {
      async getApiStatusSnapshot() {
        return { stats: { memory_count: 9 } };
      },
    };
    await refreshApiSnapshot(queryClient, { configPath });
    const knownGood = getApiSnapshot().value;
    fsPromises.readFile = async (filePath, ...args) => {
      if (filePath === configPath) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return originalReadFile.call(fsPromises, filePath, ...args);
    };

    await assert.rejects(
      refreshApiSnapshot(queryClient, { configPath }),
      (error) => error.code === 'EACCES',
    );
    const snapshot = getApiSnapshot();
    assert.strictEqual(snapshot.value, knownGood);
    assert.equal(snapshot.degraded, true);
    assert.equal(snapshot.last_error.code, 'EACCES');
  } finally {
    fsPromises.readFile = originalReadFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('API snapshot retains last-known-good data when trusted-directory collection fails', async () => {
  const originalList = permissionChecker.listTrustedDirectories;
  try {
    const queryClient = {
      async getApiStatusSnapshot() {
        return { stats: { memory_count: 10 } };
      },
    };
    await refreshApiSnapshot(queryClient, { configPath: '/does/not/exist' });
    const knownGood = getApiSnapshot().value;
    permissionChecker.listTrustedDirectories = () => {
      throw Object.assign(new Error('trusted directory store unavailable'), {
        code: 'SQLITE_IOERR',
      });
    };

    await assert.rejects(
      refreshApiSnapshot(queryClient, { configPath: '/does/not/exist' }),
      (error) => error.code === 'SQLITE_IOERR',
    );
    const snapshot = getApiSnapshot();
    assert.strictEqual(snapshot.value, knownGood);
    assert.equal(snapshot.degraded, true);
    assert.equal(snapshot.last_error.code, 'SQLITE_IOERR');
  } finally {
    permissionChecker.listTrustedDirectories = originalList;
  }
});

test('status handler uses cached runtime, health, and fallback projections without foreground brain reads', async (t) => {
  const originalGetKv = brain.getKv;
  const originalGetDb = brain.getDb;
  let measuringHandler = false;
  let foregroundReads = 0;
  brain.getKv = (...args) => {
    if (measuringHandler) foregroundReads += 1;
    return originalGetKv(...args);
  };
  brain.getDb = (...args) => {
    if (measuringHandler) foregroundReads += 1;
    return originalGetDb(...args);
  };
  t.after(() => {
    brain.getKv = originalGetKv;
    brain.getDb = originalGetDb;
  });
  const statusResponseWithoutBrainReads = () => {
    const before = foregroundReads;
    measuringHandler = true;
    try {
      const response = statusResponse();
      assert.equal(foregroundReads - before, 0);
      return response;
    } finally {
      measuringHandler = false;
    }
  };
  const runtimeProviderModel = { provider: 'claude-cli', model: 'claude-sonnet-4-5' };
  const serviceStatus = {
    alerts: [{ id: 'alert-1', service: 'ai_provider', type: 'auth' }],
    summary: { status: 'degraded', services: [] },
  };
  const fallbackRoutes = [{ id: 'anthropic:claude-sonnet-4-5', runtime_type: 'anthropic' }];
  await refreshApiSnapshot({
    async getApiStatusSnapshot() {
      return {
        stats: { memory_count: 12 }, checkpoints: {}, mempalace: {}, activity_unread: 0,
        configured_provider: 'anthropic', configured_model: 'claude-sonnet-4-5', provider: {},
        runtime_provider_model: runtimeProviderModel,
        service_status: serviceStatus,
        fallback_routes: fallbackRoutes,
      };
    },
  }, { configPath: '/does/not/exist' });

  const response = statusResponseWithoutBrainReads();

  assert.equal(response.handled, true);
  assert.equal(response.status, 200);
  assert.equal(foregroundReads, 0);
  assert.deepEqual(response.body.data.memda_runtime_provider, runtimeProviderModel.provider);
  assert.deepEqual(response.body.data.memda_runtime_model, runtimeProviderModel.model);
  assert.deepEqual(response.body.data.service_alerts, serviceStatus.alerts);
  assert.deepEqual(response.body.data.service_alert_summary, serviceStatus.summary);
  assert.deepEqual(response.body.data.fallback_routes, fallbackRoutes);
});

test('status handler returns unavailable without foreground brain reads when no snapshot exists', (t) => {
  const originalGetKv = brain.getKv;
  const originalGetDb = brain.getDb;
  let measuringHandler = false;
  let foregroundReads = 0;
  brain.getKv = (...args) => {
    if (measuringHandler) foregroundReads += 1;
    return originalGetKv(...args);
  };
  brain.getDb = (...args) => {
    if (measuringHandler) foregroundReads += 1;
    return originalGetDb(...args);
  };
  t.after(() => {
    brain.getKv = originalGetKv;
    brain.getDb = originalGetDb;
  });
  measuringHandler = true;
  let response;
  try {
    response = statusResponse();
  } finally {
    measuringHandler = false;
  }

  assert.equal(response.handled, undefined);
  assert.equal(response.status, 503);
  assert.equal(response.body.code, 'MEMDA_QUERY_SERVICE_UNAVAILABLE');
  assert.equal(foregroundReads, 0);
});

test('status handler reports missing projections and keeps last-good projections without foreground DB reads', async (t) => {
  const originalGetKv = brain.getKv;
  const originalGetDb = brain.getDb;
  let measuringHandler = false;
  let foregroundReads = 0;
  brain.getKv = (...args) => {
    if (measuringHandler) foregroundReads += 1;
    return originalGetKv(...args);
  };
  brain.getDb = (...args) => {
    if (measuringHandler) foregroundReads += 1;
    return originalGetDb(...args);
  };
  t.after(() => {
    brain.getKv = originalGetKv;
    brain.getDb = originalGetDb;
  });
  const statusResponseWithoutBrainReads = () => {
    const before = foregroundReads;
    measuringHandler = true;
    try {
      const response = statusResponse();
      assert.equal(foregroundReads - before, 0);
      return response;
    } finally {
      measuringHandler = false;
    }
  };

  await refreshApiSnapshot({
    async getApiStatusSnapshot() {
      return { configured_provider: 'openai', configured_model: 'gpt-4.1', provider: {} };
    },
  }, { configPath: '/does/not/exist' });
  const missingResponse = statusResponseWithoutBrainReads();
  assert.equal(missingResponse.status, 200);
  assert.equal(missingResponse.body.data.memda_runtime_provider, 'openai');
  assert.equal(missingResponse.body.data.memda_runtime_model, 'gpt-4.1');
  assert.deepEqual(missingResponse.body.data.service_alerts, []);
  // GET /api/memda/status carries the refresh instrumentation.
  assert.equal(missingResponse.body.data.snapshot.last_refresh.ok, true);
  assert.equal(missingResponse.body.data.snapshot.last_refresh.first, true);
  assert.deepEqual(missingResponse.body.data.snapshot.refreshes, { ok: 1, failed: 0, timed_out: 0 });
  assert.equal(missingResponse.body.data.service_alert_summary, null);
  assert.deepEqual(missingResponse.body.data.fallback_routes, []);
  assert.deepEqual(Object.keys(missingResponse.body.data.probe_errors).sort(), [
    'fallback_routes', 'runtime_provider_model', 'service_health',
  ]);

  const knownGood = {
    runtime_provider_model: { provider: 'codex-cli', model: 'gpt-5-codex' },
    service_status: {
      alerts: [{ id: 'stored-alert', status: 'active' }],
      summary: { status: 'degraded', services: [{ name: 'ai_provider', status: 'degraded' }] },
    },
    fallback_routes: [{ id: 'ollama:llama3', runtime_type: 'ollama' }],
  };
  await refreshApiSnapshot({
    async getApiStatusSnapshot() {
      return { configured_provider: 'openai', configured_model: 'gpt-5', provider: {}, ...knownGood };
    },
  }, { configPath: '/does/not/exist' });
  await assert.rejects(refreshApiSnapshot({
    async getApiStatusSnapshot() { throw new Error('reader temporarily unavailable'); },
  }));

  const lastGoodResponse = statusResponseWithoutBrainReads();
  assert.equal(lastGoodResponse.status, 200);
  assert.equal(lastGoodResponse.body.data.snapshot.degraded, true);
  assert.equal(lastGoodResponse.body.data.memda_runtime_provider, 'codex-cli');
  assert.equal(lastGoodResponse.body.data.memda_runtime_model, 'gpt-5-codex');
  assert.deepEqual(lastGoodResponse.body.data.service_alerts, knownGood.service_status.alerts);
  assert.deepEqual(lastGoodResponse.body.data.service_alert_summary, knownGood.service_status.summary);
  assert.deepEqual(lastGoodResponse.body.data.fallback_routes, knownGood.fallback_routes);
  assert.equal(foregroundReads, 0);
});

test('runtime status projection resolves API and CLI identities and reads only supplied reader state', () => {
  const storedRoutes = [
    { id: 'ollama:llama3', runtime_type: 'ollama', strict: true, secret: 'must-not-escape' },
    { id: 'anthropic:sonnet', provider_type: 'anthropic', strict: true },
  ];
  const calls = [];
  const brainView = { marker: 'readonly-reader-brain' };
  const deps = {
    resolveCompatibleModel(model, provider) {
      calls.push(['resolve', model, provider]);
      return `${provider}/${model || 'default-model'}`;
    },
    getServiceAlerts(brainArg) {
      calls.push(['alerts', brainArg]);
      return [{ id: 'alert-from-reader', service: 'ai_provider' }];
    },
    getProviderHealthStatus(provider, model, options) {
      calls.push(['health', provider, model, options.brain]);
      return { status: 'degraded', reason: 'provider probe state' };
    },
    buildServiceHealth(alerts, options) {
      calls.push(['build', alerts, options]);
      return { status: 'degraded', services: [{ name: options.activeProvider }] };
    },
    getFallbackRoutes(options) {
      calls.push(['routes', options.brain]);
      return storedRoutes;
    },
  };

  const cliProjection = projectRuntimeStatus({
    brain: brainView,
    configuredProvider: 'openai',
    configuredModel: 'gpt-5',
    authMethods: { openai: 'codex_cli' },
    env: {},
  }, deps);
  assert.deepEqual(cliProjection.runtime_provider_model, { provider: 'codex-cli', model: 'codex-cli/gpt-5' });
  // MEMDA_PROVIDER / MEMDA_MODEL env is never read here; stored KV is the authority.
  const envIgnored = projectRuntimeStatus({
    brain: brainView,
    configuredProvider: null,
    configuredModel: null,
    authMethods: {},
    env: { MEMDA_PROVIDER: 'openai', MEMDA_MODEL: 'gpt-5' },
  }, deps);
  assert.equal(envIgnored.runtime_provider_model.provider, 'anthropic');
  assert.deepEqual(cliProjection.service_status.alerts, [{ id: 'alert-from-reader', service: 'ai_provider' }]);
  assert.deepEqual(cliProjection.service_status.summary, { status: 'degraded', services: [{ name: 'codex-cli' }] });
  assert.deepEqual(cliProjection.fallback_routes, [
    { id: 'ollama:llama3', runtime_type: 'ollama' },
    { id: 'anthropic:sonnet', runtime_type: 'anthropic' },
  ]);
  assert.equal(JSON.stringify(cliProjection).includes('must-not-escape'), false);
  assert.deepEqual(storedRoutes[0], {
    id: 'ollama:llama3', runtime_type: 'ollama', strict: true, secret: 'must-not-escape',
  });

  const apiProjection = projectRuntimeStatus({
    brain: brainView,
    configuredProvider: 'anthropic',
    configuredModel: 'claude-sonnet-4-5',
    authMethods: { anthropic: 'api_key' },
    env: {},
  }, deps);
  assert.deepEqual(apiProjection.runtime_provider_model, {
    provider: 'anthropic', model: 'anthropic/claude-sonnet-4-5',
  });
  assert.equal(calls.filter(([name]) => name === 'resolve').length, 3);
  assert.ok(calls.filter(([name]) => name === 'alerts' || name === 'routes')
    .every(([, suppliedBrain]) => suppliedBrain === brainView));
  assert.ok(calls.filter(([name]) => name === 'health')
    .every(([, , , suppliedBrain]) => suppliedBrain === brainView));

  let routingWrites = 0;
  const readonlyBrain = {
    getKv(key) {
      if (key === 'service_alerts') return JSON.stringify([{ id: 'persisted-alert', service: 'ai_provider' }]);
      if (key === 'provider_health_status') return '{}';
      return '';
    },
    getModelRoutingPolicy() {
      return {
        policy: { seeded_at: '2026-09-01T00:00:00.000Z' },
        routes: { effective: [
          { provider_type: 'ollama', runtime_type: 'ollama', model: 'llama3', enabled: true },
          { provider_type: 'anthropic', runtime_type: 'anthropic', model: 'sonnet', enabled: true },
        ] },
      };
    },
    ensureModelRoutingPolicy() {
      return { mode: 'strict', cli_tail: true, finalization_fallback: true };
    },
    setKv() { routingWrites += 1; throw new Error('read-only projection attempted a write'); },
    updateModelRoutingPolicy() { routingWrites += 1; throw new Error('read-only projection attempted a write'); },
    seedModelRoutingPolicyRoutes() { routingWrites += 1; throw new Error('read-only projection attempted a write'); },
    replaceModelRoutingPolicyRoutes() { routingWrites += 1; throw new Error('read-only projection attempted a write'); },
  };
  const actualProjection = projectRuntimeStatus({
    brain: readonlyBrain,
    configuredProvider: 'anthropic',
    configuredModel: 'claude-sonnet-4-5',
    authMethods: {},
    env: {},
  });
  assert.deepEqual(actualProjection.service_status.alerts, [
    { id: 'persisted-alert', service: 'ai_provider' },
  ]);
  assert.equal(actualProjection.fallback_routes.length, 1);
  assert.deepEqual(actualProjection.fallback_routes[0], {
    id: 'ollama', runtime_type: 'ollama',
  });
  assert.equal(routingWrites, 0);
});
