'use strict';

const errorSink = require('./error-sink');

// Peak live read connections: daemon 1 + brain owner 1 + brain readers 2 + one
// db-process child per scheduler pool (6: llm, llm_background, embedding, io,
// task, maintenance) + the default db-process child 1 + tool process 1 = 12.
const DEFAULT_MAX_CONNECTIONS = 12;
let runtimeStatusProvider = () => ({});

function configureRuntimeStatusProvider(provider) {
  const next = typeof provider === 'function' ? provider : () => ({});
  const previous = runtimeStatusProvider;
  runtimeStatusProvider = next;
  return () => {
    if (runtimeStatusProvider === next) runtimeStatusProvider = previous;
  };
}

function appendNestedProbeErrors(target, prefix, source) {
  if (!source || typeof source !== 'object') return;
  for (const [name, value] of Object.entries(source)) {
    target[`${prefix}.${name}`] = {
      code: String(value?.code || 'MEMDA_SQLITE_BUDGET_PROBE_FAILED').slice(0, 80),
      message: String(value?.message || value || 'probe failed').slice(0, 160),
    };
  }
}

function maxConnections(env = process.env) {
  const parsed = Number(env.MEMDA_SQLITE_MAX_CONNECTIONS);
  return Number.isFinite(parsed) ? Math.max(4, Math.min(16, Math.trunc(parsed))) : DEFAULT_MAX_CONNECTIONS;
}

function getSqliteConnectionBudgetStatus() {
  let daemon = 0;
  let owner = 0;
  let query = 0;
  let runtime = 0;
  let phantom = 0;
  const probeErrors = {};
  const probe = (name, read) => {
    try {
      return read();
    } catch (error) {
      probeErrors[name] = {
        code: String(error?.code || 'MEMDA_SQLITE_BUDGET_PROBE_FAILED').slice(0, 80),
        message: String(error?.message || error).slice(0, 160),
      };
      errorSink.report('sqlite-connection-budget', `${name}-probe`, error);
      return 0;
    }
  };
  // brain-events.getBrainCapabilities(), not require('../brain'). A process
  // that never required brain.js at all (no setBrainCapabilities() call yet) is "not open",
  // same as old require('../brain').isDbOpen() was on a process that never called initDb() —
  // caught HERE, separately from isDbOpen() itself, so a real isDbOpen() throw (the thing
  // this whole probe/probeErrors mechanism exists to catch and report) still propagates to
  // the outer probe() below instead of being swallowed into a silent "0 open connections".
  daemon = probe('daemon', () => {
    let capabilities;
    try {
      capabilities = require('./brain-events').getBrainCapabilities();
    } catch {
      return 0;
    }
    return capabilities.isDbOpen?.() ? 1 : 0;
  });
  owner = probe('owner', () => (
    require('./brain-owner-worker-client').getSharedBrainOwnerClient()?.getStatus?.().ready ? 1 : 0
  ));
  query = probe('query', () => {
    const workers = require('./brain-read-pool-client').getSharedBrainReadPoolClient()?.getStatus?.().workers || [];
    return workers.filter((worker) => worker.ready).length;
  });
  const runtimeSnapshot = probe('runtime', () => {
    const status = runtimeStatusProvider() || {};
    const workers = status.workers || [];
    appendNestedProbeErrors(probeErrors, 'runtime.pool', status.probe_errors);
    workers.forEach((worker, index) => {
      const slot = worker?.slot == null ? index : worker.slot;
      appendNestedProbeErrors(probeErrors, `runtime.worker.${slot}`, worker?.probe_errors);
    });
    // Only a `ready` worker that is still reporting a live SQLite handle
    // counts against the budget. A retired/crashed worker whose
    // `dbConnectionOpen` flag never got cleared is a phantom, not a live
    // connection — count it separately so ops can see the leakage without
    // it starving real work.
    let openRuntime = workers.filter((worker) => worker.ready && worker.dbConnectionOpen).length;
    let staleRuntime = workers.filter((worker) => worker.dbConnectionOpen && !worker.ready).length;
    const toolProcess = status.toolProcess || {};
    appendNestedProbeErrors(probeErrors, 'runtime.tool_process', toolProcess.probe_errors);
    // One db-process child per scheduler pool (plus the default one): each is
    // counted by the same rules, keyed so a probe error names its child.
    for (const [key, dbProcess] of Object.entries(status.dbProcesses || {})) {
      appendNestedProbeErrors(probeErrors, `runtime.db_process.${key}`, dbProcess?.probe_errors);
      if (dbProcess?.ready && dbProcess.dbConnectionOpen) openRuntime += 1;
      else if (dbProcess?.dbConnectionOpen && !dbProcess.ready) staleRuntime += 1;
      openRuntime += Math.max(0, Number(dbProcess?.retiringConnections) || 0);
      if (!(dbProcess?.ready && dbProcess.dbConnectionOpen)) openRuntime += Math.max(0, Number(dbProcess?.startupConnectionReserved) || 0);
    }
    if (toolProcess.ready && toolProcess.dbConnectionOpen) openRuntime += 1;
    else if (toolProcess.dbConnectionOpen && !toolProcess.ready) staleRuntime += 1;
    openRuntime += Math.max(0, Number(toolProcess.retiringConnections) || 0);
    if (!(toolProcess.ready && toolProcess.dbConnectionOpen)) openRuntime += Math.max(0, Number(toolProcess.startupConnectionReserved) || 0);
    return { runtime: openRuntime, phantom: staleRuntime };
  });
  if (runtimeSnapshot && typeof runtimeSnapshot === 'object') {
    runtime = runtimeSnapshot.runtime;
    phantom = runtimeSnapshot.phantom;
  }
  const open = daemon + owner + query + runtime;
  const max = maxConnections();
  return {
    open,
    max,
    available: Math.max(0, max - open),
    over_budget: open > max,
    by_role: { daemon, owner, query, runtime, phantom },
    probe_errors: probeErrors,
  };
}

function assertRuntimeCapacity(requested = 1) {
  const status = getSqliteConnectionBudgetStatus();
  if (Object.keys(status.probe_errors).length > 0) {
    const error = new Error('SQLite connection budget is unknown because one or more probes failed');
    error.code = 'MEMDA_SQLITE_CONNECTION_BUDGET_UNKNOWN';
    error.retryAfterMs = 1000;
    error.status = status;
    errorSink.report('sqlite-connection-budget', 'runtime-capacity-unknown', error);
    throw error;
  }
  if (status.open + Math.max(0, Number(requested) || 0) <= status.max) return status;
  const error = new Error(`SQLite connection budget exhausted (${status.open}/${status.max})`);
  error.code = 'MEMDA_SQLITE_CONNECTION_BUDGET';
  error.retryAfterMs = 1000;
  error.status = status;
  throw error;
}

module.exports = {
  assertRuntimeCapacity,
  configureRuntimeStatusProvider,
  getSqliteConnectionBudgetStatus,
  maxConnections,
};
