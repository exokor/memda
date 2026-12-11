'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const healthApi = require('../lib/api/health');

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

test('health route preserves the legacy status, headers, and bounded payload fields', async () => {
  healthApi.configure({
    currentInstanceEnvelope: () => ({ id: 'instance-1' }),
    getStartedAt: () => 1_000,
    now: () => 3_500,
    dbModule: {
      getSqliteDriverStatus: () => ({ ready: true }),
      getStorageRisk: () => ({ level: 'normal' }),
    },
    getStorageBackends: () => ({ core: 'sqlite' }),
    errorSink: { snapshot: () => ({ total: 0 }) },
    getErrorRuntimeRollup: () => ({ emitted: 0 }),
    headlessWorker: { getStatus: () => ({ ready: true }) },
    getCoopScheduler: () => ({ statusReport: () => [{ name: 'q', quarantined: true }, { name: 'ok', quarantined: false }] }),
  });
  const res = responseRecorder();
  await healthApi.handleHealth({}, res);
  assert.equal(res.status, 200);
  assert.deepEqual(res.headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    uptime: 2,
    instance: { id: 'instance-1' },
    sqlite_driver: { ready: true },
    sqlite_storage_risk: { level: 'normal' },
    storage_backend: { core: 'sqlite' },
    errors: { total: 0 },
    error_runtime_rollup: { emitted: 0 },
    headless_worker: { ready: true },
    coop_scheduler: { enabled: true, quarantined: ['q'] },
  });
});

test('server delegates /api/health through the route registry with no legacy branch', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const handleApiStart = source.indexOf('async function handleApi(req, res, url)');
  const handleApiEnd = source.indexOf('\nfunction apiGetProjects', handleApiStart);
  const handleApi = source.slice(handleApiStart, handleApiEnd);
  assert.doesNotMatch(handleApi, /url\.pathname === '\/api\/health'/);
  assert.match(source, /healthApi\.configure\(\{/);
  assert.match(source, /healthApi\.register\(\);/);
});

test('model-registry change notice broadcasts one model-registry data-changed and is loopback-only', async () => {
  const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
  const modelsApi = require('../lib/api/models');
  const broadcasts = [];
  // The notice must also drop the server-side Lead-options cache; the dep is
  // passed through the REAL configure() (the native-subagent Clear 503 lesson: a dep dropped
  // in configure() ships silently), so this spy proves the handler actually calls it.
  let invalidated = 0;
  modelsApi.configure({
    broadcastDataChanged: (...args) => broadcasts.push(args),
    invalidateLeadModelOptions: () => { invalidated += 1; },
  });
  const res = {
    status: 0,
    writeHead(status) { this.status = status; },
    end() { this.ended = true; },
  };
  modelsApi.handleModelRegistryChanged({ resume() {} }, res);
  assert.deepEqual(broadcasts, [['model-registry', 'changed']]);
  assert.equal(invalidated, 1, 'the notice also invalidates the Lead-options cache');
  assert.equal(res.status, 204);
  assert.equal(res.ended, true);

  const rule = getHttpAuthRule('POST', '/api/internal/model-registry/changed');
  const remoteAdmin = { authenticated: true, isLoopback: false, scopes: new Set(['admin']), stepUpFresh: true };
  assert.deepEqual(authorize(remoteAdmin, rule), { ok: false, status: 403, code: 'loopback_only' });
  assert.deepEqual(authorize({ ...remoteAdmin, isLoopback: true }, rule), { ok: true });
});

test('an unauthenticated loopback POST is authorized for the model-registry notice; a remote one is not', () => {
  const { resolveAuthContext } = require('../lib/auth-context');
  const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
  const rule = getHttpAuthRule('POST', '/api/internal/model-registry/changed');
  const url = new URL('http://127.0.0.1/api/internal/model-registry/changed');
  const req = { method: 'POST', headers: {} };
  const loopback = resolveAuthContext(req, url, { isLocalhost: () => true });
  assert.deepEqual(authorize(loopback, rule, { enforceStepUp: true }), { ok: true });
  const remote = resolveAuthContext(req, url, { isLocalhost: () => false });
  assert.equal(authorize(remote, rule, { enforceStepUp: true }).ok, false);
});
