'use strict';

const { registerApiRoutes } = require('../api-router');

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

async function handleHealth(req, res) {
  void req;
  const coopScheduler = _deps.getCoopScheduler();
  const dbModule = _deps.dbModule;
  const payload = {
    ok: true,
    uptime: Math.floor((_deps.now() - _deps.getStartedAt()) / 1000),
    instance: _deps.currentInstanceEnvelope(),
    sqlite_driver: typeof dbModule.getSqliteDriverStatus === 'function'
      ? dbModule.getSqliteDriverStatus()
      : undefined,
    sqlite_storage_risk: typeof dbModule.getStorageRisk === 'function'
      ? dbModule.getStorageRisk()
      : undefined,
    storage_backend: { ..._deps.getStorageBackends() },
    errors: _deps.errorSink.snapshot(),
    error_runtime_rollup: _deps.getErrorRuntimeRollup(),
    headless_worker: _deps.headlessWorker.getStatus(),
    coop_scheduler: {
      enabled: !!coopScheduler,
      quarantined: coopScheduler ? coopScheduler.statusReport().filter((job) => job.quarantined).map((job) => job.name) : [],
    },
  };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function register() {
  registerApiRoutes('health', [
    { method: 'GET', path: '/api/health', handler: handleHealth },
  ]);
}

module.exports = { configure, handleHealth, register };
