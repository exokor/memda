'use strict';

// Hermetic tests for the `request()`-level fix in lib/runtime-worker-pool.js:
// a db-heavy request must not demand +1 budget capacity when the singleton
// db-process is already live and already counted (that was a double-count
// that permanently deadlocked every subsequent db-heavy job once the budget
// filled up), but it must still ask for +1 when the db-process does not
// exist yet, since creating it is exactly what that +1 is for.

const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const path = require('node:path');
const { RuntimeWorkerPoolManager } = require('../lib/runtime-worker-pool');
const { configureRuntimeStatusProvider } = require('../lib/sqlite-connection-budget');

const workerPath = path.join(__dirname, 'fixtures', 'worker-thread-pool-fixture.js');

// These scenarios fill a six-connection budget exactly (open == max), so they
// pin the ceiling instead of following DEFAULT_MAX_CONNECTIONS.
let previousMaxConnections;
before(() => {
  previousMaxConnections = process.env.MEMDA_SQLITE_MAX_CONNECTIONS;
  process.env.MEMDA_SQLITE_MAX_CONNECTIONS = '6';
});
after(() => {
  if (previousMaxConnections === undefined) delete process.env.MEMDA_SQLITE_MAX_CONNECTIONS;
  else process.env.MEMDA_SQLITE_MAX_CONNECTIONS = previousMaxConnections;
});

// Bypasses real concurrency/RSS gating so these tests exercise only the
// budget-request logic in RuntimeWorkerPoolManager#request.
const passthroughGovernor = {
  setRuntimeStatusProvider() {},
  acquire() { return { release() {} }; },
  getStatus() { return {}; },
};

function newManager() {
  return new RuntimeWorkerPoolManager({
    workerPath,
    resourceGovernor: passthroughGovernor,
    logger: { log() {}, warn() {}, error() {} },
  });
}

async function withRuntimeBudgetStatus(status, fn) {
  const restore = configureRuntimeStatusProvider(() => status);
  try {
    return await fn();
  } finally {
    restore();
  }
}

test('a db-heavy request bootstraps the db-process without deadlocking at open=5', async () => {
  const manager = newManager();
  const fakeDbPool = {
    getStatus: () => ({ ready: false, dbConnectionOpen: false }),
    request: async () => ({ ok: true, via: 'db-process' }),
  };
  manager.getDbProcessPool = () => fakeDbPool;

  await withRuntimeBudgetStatus({
    workers: Array.from({ length: 5 }, () => ({ ready: true, dbConnectionOpen: true })),
    dbProcesses: { io: { ready: false, dbConnectionOpen: false } },
  }, async () => {
    const result = await manager.request('scheduler.runJob', { jobName: 'backfill' }, { heavy: true });
    assert.deepEqual(result, { ok: true, via: 'db-process' });
  });
});

test('a second db-heavy request against a live counted db-process does not double-count capacity', async () => {
  const manager = newManager();
  const fakeDbPool = {
    getStatus: () => ({ ready: true, dbConnectionOpen: true }),
    request: async () => ({ ok: true, via: 'db-process' }),
  };
  manager.getDbProcessPool = () => fakeDbPool;

  // open == max already, entirely because the live db-process itself is one
  // of the counted connections. The old code always asked for +1 here and
  // would reject every request forever once the pool reached this state.
  await withRuntimeBudgetStatus({
    workers: Array.from({ length: 5 }, () => ({ ready: true, dbConnectionOpen: true })),
    dbProcesses: { io: { ready: true, dbConnectionOpen: true } },
  }, async () => {
    const result = await manager.request('scheduler.runJob', { jobName: 'backfill' }, { heavy: true });
    assert.deepEqual(result, { ok: true, via: 'db-process' });
  });
});

test('a db-heavy request is still rejected when a brand-new connection would exceed budget', async () => {
  const manager = newManager();
  const fakeDbPool = {
    getStatus: () => ({ ready: false, dbConnectionOpen: false }),
    request: async () => ({ ok: true, via: 'db-process' }),
  };
  manager.getDbProcessPool = () => fakeDbPool;

  await withRuntimeBudgetStatus({
    workers: Array.from({ length: 6 }, () => ({ ready: true, dbConnectionOpen: true })),
    dbProcesses: { io: { ready: false, dbConnectionOpen: false } },
  }, async () => {
    await assert.rejects(
      manager.request('scheduler.runJob', { jobName: 'backfill' }, { heavy: true }),
      (error) => error.code === 'MEMDA_SQLITE_CONNECTION_BUDGET',
    );
  });
});

test('runtime worker requests pass explicit criticality through to the governor', async () => {
  let observed = null;
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    resourceGovernor: {
      setRuntimeStatusProvider() {},
      acquire(meta) {
        observed = meta;
        return { release() {} };
      },
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  manager.getToolProcessPool = () => ({ getStatus: () => ({ ready: true, dbConnectionOpen: true }), request: async () => ({ ok: true }) });

  await manager.request(
    'mcp.executeTool',
    { jobName: 'search_memories' },
    { heavy: true, criticality: 'interactive', poolName: 'foreground' },
  );

  assert.equal(observed.criticality, 'interactive');
  assert.equal(observed.heavy, true);
});

test('runtime start returns only after synchronous admission and releases on completion', async () => {
  let released = 0;
  let finish;
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    resourceGovernor: {
      setRuntimeStatusProvider() {},
      acquire(meta) {
        assert.equal(meta.criticality, 'interactive');
        return { release() { released += 1; } };
      },
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  manager.getToolProcessPool = () => ({
    getStatus: () => ({ ready: true, dbConnectionOpen: true }),
    request: () => new Promise((resolve) => { finish = resolve; }),
  });

  const started = manager.start(
    'mcp.executeTool',
    { jobName: 'search_memories' },
    { heavy: true, criticality: 'interactive' },
  );
  assert.equal(started.started, true);
  assert.equal(released, 0);
  finish({ ok: true });
  await started.completion;
  assert.equal(released, 1);
});

test('scheduler admission is physically bounded by its process, not governor heavy leases', async () => {
  const observed = [];
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    resourceGovernor: { setRuntimeStatusProvider() {}, acquire(meta) { observed.push(meta); return { release() {} }; } },
    logger: { log() {}, warn() {}, error() {} },
  });
  manager.getDbProcessPool = () => ({ getStatus: () => ({ ready: true, dbConnectionOpen: true }), request: async () => ({ ok: true }) });
  await manager.request('scheduler.runJob', { jobName: 'backfill' }, { heavy: true });
  assert.equal(observed[0].heavy, false);
  assert.equal(observed[0].dbHeavy, false);
});

test('lane capacity reflects the two-slot scheduler process rather than unused thread lanes', () => {
  const manager = newManager();
  manager._dbProcessPools.set('llm', { getStatus: () => ({ activeCount: 2, pending: 0 }) });
  manager._dbProcessPools.set('io', { getStatus: () => ({ activeCount: 1, pending: 0 }) });
  assert.equal(manager.getCapacityFor('llm'), 0);
  assert.equal(manager.getCapacityFor('io'), 1);
});

test('two held scheduler jobs do not consume governor heavy admission needed by foreground work', async () => {
  const admitted = [];
  const held = [];
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    resourceGovernor: { setRuntimeStatusProvider() {}, acquire(meta) { admitted.push(meta); return { release() {} }; } },
    logger: { log() {}, warn() {}, error() {} },
  });
  manager.getDbProcessPool = () => ({
    getStatus: () => ({ ready: true, dbConnectionOpen: true }),
    request: () => new Promise((resolve) => held.push(resolve)),
  });
  manager.getToolProcessPool = () => ({
    getStatus: () => ({ ready: true, dbConnectionOpen: false }),
    request: async () => ({ ok: true, via: 'foreground-tool' }),
  });
  const first = manager.start('scheduler.runJob', { jobName: 'backfill' }, { heavy: true });
  const second = manager.start('scheduler.runJob', { jobName: 'think' }, { heavy: true });
  const foreground = await manager.request('mcp.executeTool', { jobName: 'context' }, { heavy: true });
  assert.deepEqual(foreground, { ok: true, via: 'foreground-tool' });
  assert.equal(admitted.length, 3);
  assert.deepEqual(admitted.slice(0, 2).map((meta) => [meta.heavy, meta.dbHeavy]), [[false, false], [false, false]]);
  assert.equal(admitted[2].heavy, true);
  held.forEach((resolve) => resolve({ ok: true }));
  await Promise.all([first.completion, second.completion]);
});

test('logical CPU lanes share one physical executor and status counts it once', async () => {
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    env: { MEMDA_RUNTIME_WORKER_POOL_SIZE: '2' },
    resourceGovernor: passthroughGovernor,
    logger: { log() {}, warn() {}, error() {} },
  });
  const foreground = manager.getPool('foreground');
  assert.strictEqual(manager.getPool('io'), foreground);
  assert.strictEqual(manager.getPool('llm'), foreground);
  assert.strictEqual(manager.getPool('unknown-lane'), foreground);
  const status = manager.getStatus();
  assert.equal(status.compute.size, 2);
  assert.equal(status.size, 2);
  assert.equal(status.lanes.foreground.size, 2);
  assert.equal(status.lanes.io.size, 2);
  assert.equal(status.lanes.llm.size, 2);
  assert.equal(manager.getCapacityFor('unknown-lane'), 2);
  let broadcasts = 0;
  let closes = 0;
  foreground.getStatus = () => ({ workers: [{ ready: true }], size: 2, busy: 0, queuedOrRunning: 0, available: 2 });
  foreground.broadcast = async () => { broadcasts += 1; return [{ ok: true }]; };
  foreground.close = async () => { closes += 1; };
  await manager.broadcast('memory.applyPressure', {});
  await manager.applyMemoryPressure();
  await manager.close();
  assert.equal(broadcasts, 2, 'broadcast and pressure each target the physical pool once');
  assert.equal(closes, 1);
});

test('unknown capacity names use shared compute even when scheduler process is saturated', () => {
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    env: { MEMDA_RUNTIME_WORKER_POOL_SIZE: '2' },
    resourceGovernor: passthroughGovernor,
    logger: { log() {}, warn() {}, error() {} },
  });
  manager._dbProcessPools.set('llm', { getStatus: () => ({ activeCount: 2, pending: 0 }) });
  assert.equal(manager.getCapacityFor('scheduler'), 0);
  assert.equal(manager.getCapacityFor('unknown-cpu-lane'), 2);
});

test('compute close failure does not prevent process cleanup or alias reset', async () => {
  const manager = new RuntimeWorkerPoolManager({ workerPath, resourceGovernor: passthroughGovernor, logger: { log() {}, warn() {}, error() {} } });
  const compute = manager.getPool('foreground');
  let dbClosed = 0;
  let toolClosed = 0;
  compute.close = async () => { throw new Error('compute close failed'); };
  manager._dbProcessPools.set('default', { close: async () => { dbClosed += 1; } });
  manager._toolProcessPool = { close: async () => { toolClosed += 1; } };
  await manager.close();
  assert.equal(dbClosed, 1);
  assert.equal(toolClosed, 1);
  assert.equal(manager._computePool, null);
  assert.equal(manager._pools.size, 0);
});

test('remote model-admin requests use the db process without governor heavy admission', async () => {
  const admitted = [];
  let releaseRemote;
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    resourceGovernor: { setRuntimeStatusProvider() {}, acquire(meta) { admitted.push(meta); return { release() {} }; } },
    logger: { log() {}, warn() {}, error() {} },
  });
  manager.getDbProcessPool = () => ({
    getStatus: () => ({ ready: true, dbConnectionOpen: true }),
    request: (op) => op === 'modelAdmin.remoteRequest'
      ? new Promise((resolve) => { releaseRemote = resolve; })
      : Promise.resolve({ ok: true, via: 'db' }),
  });
  manager.getToolProcessPool = () => ({
    getStatus: () => ({ ready: true, dbConnectionOpen: false }),
    request: async () => ({ ok: true, via: 'foreground-control' }),
  });
  const remote = manager.start('modelAdmin.remoteRequest', { jobName: 'remote-model-admin' }, { heavy: false });
  const foreground = await manager.request('mcp.executeTool', { jobName: 'owner-control' }, { heavy: true });
  assert.deepEqual(foreground, { ok: true, via: 'foreground-control' });
  assert.deepEqual(admitted[0].heavy, false);
  assert.deepEqual(admitted[0].dbHeavy, false);
  assert.equal(admitted[1].heavy, true);
  releaseRemote({ ok: true, via: 'db' });
  assert.deepEqual(await remote.completion, { ok: true, via: 'db' });
});

test('scheduler.runJob routes to the child of its scheduler pool; other db-process work keeps the default child', async () => {
  const manager = newManager();
  const keys = [];
  manager.getDbProcessPool = (key = 'default') => {
    keys.push(key);
    return { getStatus: () => ({ ready: true, dbConnectionOpen: true }), request: async () => ({ ok: true }) };
  };
  await manager.request('scheduler.runJob', { jobName: 'think', schedulerPool: 'llm' }, { heavy: true, schedulerPool: 'llm' });
  await manager.request('scheduler.runJob', { jobName: 'ingest', schedulerPool: 'io' }, { heavy: true });
  // `tasks.runById` became `jobs.runNow` (http/jobs-api.js starts a run
  // with it). It keeps `tasks.runById`'s classification — heavy + interactive,
  // db-process child `default` — so this assertion is unchanged in substance.
  await manager.request('jobs.runNow', { jobId: 'j1', runId: 'r1' }, { heavy: true, criticality: 'interactive' });
  await manager.request('modelAdmin.remoteRequest', {}, { heavy: false });
  await manager.request('scheduler.runJob', { jobName: 'x' }, { heavy: true });
  assert.deepEqual(keys, ['llm', 'io', 'default', 'default', 'default']);
});

test('getDbProcessPool keeps one child per normalized key and names each child', () => {
  const manager = newManager();
  const llm = manager.getDbProcessPool('llm');
  assert.strictEqual(manager.getDbProcessPool('LLM'), llm);
  assert.notStrictEqual(manager.getDbProcessPool('io'), llm);
  assert.strictEqual(manager.getDbProcessPool(), manager.getDbProcessPool('default'));
  assert.strictEqual(manager.getDbProcessPool('not a safe key!'), manager.getDbProcessPool('default'));
  assert.strictEqual(manager.getDbProcessPool('x'.repeat(41)), manager.getDbProcessPool('default'));
  assert.equal(llm.poolName, 'memda-runtime:db-process:llm');
  assert.equal(manager.getDbProcessPool('default').poolName, 'memda-runtime:db-process:default');
  assert.deepEqual([...manager._dbProcessPools.keys()].sort(), ['default', 'io', 'llm']);
});

test('the connection budget check looks at the target child only', async () => {
  const manager = newManager();
  const live = { getStatus: () => ({ ready: true, dbConnectionOpen: true }), request: async () => ({ ok: true }) };
  const absent = { getStatus: () => ({ ready: false, dbConnectionOpen: false }), request: async () => ({ ok: true }) };
  manager._dbProcessPools.set('io', live);
  manager._dbProcessPools.set('llm', absent);
  // open == max because the live io child is one of the six counted connections.
  await withRuntimeBudgetStatus({
    workers: Array.from({ length: 5 }, () => ({ ready: true, dbConnectionOpen: true })),
    dbProcesses: { io: { ready: true, dbConnectionOpen: true } },
  }, async () => {
    assert.deepEqual(await manager.request('scheduler.runJob', { jobName: 'ingest' }, { heavy: true, schedulerPool: 'io' }), { ok: true });
    await assert.rejects(
      manager.request('scheduler.runJob', { jobName: 'think' }, { heavy: true, schedulerPool: 'llm' }),
      (error) => error.code === 'MEMDA_SQLITE_CONNECTION_BUDGET',
    );
  });
});

test('capacity follows the job pool child; a missing child is fully free; scheduler is the tightest child', () => {
  const manager = newManager();
  manager._dbProcessPools.set('llm', { getStatus: () => ({ activeCount: 2, pending: 0 }) });
  manager._dbProcessPools.set('io', { getStatus: () => ({ activeCount: 1, pending: 0 }) });
  assert.equal(manager.getCapacityFor('think'), 0, 'think runs in the llm lane');
  assert.equal(manager.getCapacityFor('ingest'), 1, 'ingest runs in the io lane');
  assert.equal(manager.getCapacityFor('maintenance'), 2, 'no maintenance child yet');
  assert.equal(manager.getCapacityFor('scheduler'), 0);
});

test('status reports every db-process child under dbProcesses, compact and full', () => {
  const manager = newManager();
  manager._dbProcessPools.set('io', { getStatus: () => ({ ready: true, pid: 11, rssBytes: 100 }) });
  manager._dbProcessPools.set('llm', { getStatus: () => ({ ready: false, pid: null }) });
  const full = manager.getStatus({ includeGovernor: false });
  assert.deepEqual(Object.keys(full.dbProcesses).sort(), ['io', 'llm']);
  assert.equal(full.dbProcesses.io.pid, 11);
  const compact = manager.getStatus({ compact: true, includeGovernor: false });
  assert.equal(compact.dbProcesses.io.rss_bytes, 100);
  assert.equal(compact.dbProcesses.llm.ready, false);
  assert.equal('dbProcess' in full || 'dbProcess' in compact, false);
});

test('pressure, handler updates, recycle and close reach every db-process child', async () => {
  const manager = newManager();
  const calls = [];
  const child = (key) => ({
    getStatus: () => ({ ready: true }),
    request: async (op) => { calls.push(`${key}:${op}`); return {}; },
    _retire: () => { calls.push(`${key}:retire`); },
    close: async () => { calls.push(`${key}:close`); },
  });
  manager._dbProcessPools.set('io', child('io'));
  manager._dbProcessPools.set('llm', child('llm'));
  await manager.applyMemoryPressure();
  assert.equal(manager.recycleDbCapacity().dbProcessRetired, true);
  const handler = () => {};
  manager.setWorkerRequestHandler(handler);
  assert.strictEqual(manager._dbProcessPools.get('llm').workerRequestHandler, handler);
  await manager.close();
  assert.deepEqual(calls.sort(), [
    'io:close', 'io:memory.applyPressure', 'io:retire',
    'llm:close', 'llm:memory.applyPressure', 'llm:retire',
  ]);
  assert.equal(manager._dbProcessPools.size, 0);
});

// Cadence-derived idle retirement: a scheduler pool's child stays
// resident only while that pool's jobs keep arriving within the warm gap; a rare pool's
// child retires shortly after its job. One child per pool is unchanged.
const { schedulerChildIdleTimeoutMs, SCHEDULER_CHILD_WARM_GAP_MS, SCHEDULER_CHILD_COLD_GRACE_MS } = require('../lib/runtime-worker-policy');
const { RuntimeProcessPool } = require('../lib/runtime-process-pool');

test('scheduler child idle window: unknown cadence waits one warm gap, frequent stays warm, rare retires quickly', () => {
  const defaultIdleMs = 5 * 60 * 1000;
  assert.equal(SCHEDULER_CHILD_WARM_GAP_MS, 60000);
  assert.equal(SCHEDULER_CHILD_COLD_GRACE_MS, 10000);
  assert.equal(schedulerChildIdleTimeoutMs(null, { defaultIdleMs }), 60000, 'first job: one warm window to show the cadence');
  assert.equal(schedulerChildIdleTimeoutMs(30000, { defaultIdleMs }), 120000, '30 s ticks (io/task/embedding) stay warm');
  assert.equal(schedulerChildIdleTimeoutMs(60000, { defaultIdleMs }), 120000, 'the warm gap is inclusive');
  assert.equal(schedulerChildIdleTimeoutMs(120000, { defaultIdleMs }), 10000, 'think every 120 s retires after a short grace');
  assert.equal(schedulerChildIdleTimeoutMs(3600000, { defaultIdleMs }), 10000, 'reflect every hour retires after a short grace');
  assert.equal(schedulerChildIdleTimeoutMs(30000, { defaultIdleMs: 90000 }), 90000, 'never longer than the pool default');
  assert.equal(schedulerChildIdleTimeoutMs(-1, { defaultIdleMs }), 60000, 'a nonsense gap is treated as unknown');
  assert.equal(schedulerChildIdleTimeoutMs(500, { defaultIdleMs, warmGapMs: 1000, coldGraceMs: 100 }), 2000);
  assert.equal(schedulerChildIdleTimeoutMs(5000, { defaultIdleMs, warmGapMs: 1000, coldGraceMs: 100 }), 100);
});

test('each scheduler pool learns its own cadence; the default child keeps the static idle timeout', async () => {
  let now = 1_000_000;
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    resourceGovernor: passthroughGovernor,
    logger: { log() {}, warn() {}, error() {} },
    now: () => now,
  });
  const io = manager.getDbProcessPool('io');
  const llm = manager.getDbProcessPool('llm');
  const defaultChild = manager.getDbProcessPool();
  for (const pool of [io, llm, defaultChild]) {
    pool.getStatus = () => ({ ready: true, dbConnectionOpen: true });
    pool.request = async () => ({ ok: true });
  }
  const job = (schedulerPool) => manager.request('scheduler.runJob', { jobName: 'x', schedulerPool }, { heavy: true, schedulerPool });
  assert.equal(defaultChild.idleTimeoutFn, null, 'default child: no cadence policy');
  assert.equal(io._idleWindowMs(), 60000, 'no job yet: one warm window');
  await job('io');
  await job('llm');
  now += 30000;
  await job('io');
  assert.equal(io._idleWindowMs(), 120000, 'io at a 30 s cadence stays warm');
  assert.equal(llm._idleWindowMs(), 60000, 'an io job does not change the llm cadence');
  now += 90000;
  await job('llm');
  assert.equal(llm._idleWindowMs(), 10000, 'llm at a 120 s cadence retires after the grace');
  assert.equal(io._idleWindowMs(), 120000);
  await manager.request('jobs.runNow', { jobId: 'j1' }, { heavy: true, criticality: 'interactive' });
  assert.equal(defaultChild._idleWindowMs(), defaultChild.idleTimeoutMs);
  await manager.close();
});

test('an idle child retires on the window its pool policy names, re-read each time it goes idle', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let windowMs = 10000;
  const pool = new RuntimeProcessPool({ workerPath: __filename, idleTimeoutFn: () => windowMs });
  const killed = [];
  const arm = (pid) => {
    pool.child = { connected: true, kill(signal) { killed.push([pid, signal]); } };
    pool.status.ready = true;
    pool.status.pid = pid;
    pool._armIdle();
  };
  arm(1);
  assert.equal(pool.getStatus().idleTimeoutMs, 10000);
  t.mock.timers.tick(9999);
  assert.equal(pool.status.pid, 1, 'still resident inside its window');
  t.mock.timers.tick(1);
  assert.equal(pool.status.pid, null);
  assert.equal(pool.status.retiredIdle, 1);
  assert.deepEqual(killed, [[1, 'SIGKILL']]);
  windowMs = 120000;
  arm(2);
  t.mock.timers.tick(60000);
  assert.equal(pool.status.pid, 2, 'a warm window keeps the next child resident');
  windowMs = 0;
  pool._armIdle();
  assert.equal(pool.getStatus().idleTimeoutMs, pool.idleTimeoutMs, 'a non-positive answer falls back to the static timeout');
  windowMs = 10 * 60 * 1000;
  pool._armIdle();
  assert.equal(pool.getStatus().idleTimeoutMs, pool.idleTimeoutMs, 'never longer than the static timeout');
  pool._clearIdle();
  pool.child = null;
});

test('compact db-process status carries idle retirements and the armed idle window', () => {
  const manager = newManager();
  manager._dbProcessPools.set('llm', { getStatus: () => ({ ready: false, pid: null, retiredIdle: 3, idleTimeoutMs: 10000 }) });
  const compact = manager.getStatus({ compact: true, includeGovernor: false });
  assert.equal(compact.dbProcesses.llm.retired_idle, 3);
  assert.equal(compact.dbProcesses.llm.idle_timeout_ms, 10000);
});

// The small profile collapses the per-pool children
// into two classes. The profile is injected through the manager's own `env`, never
// by mutating process.env.
function twoClassManager(options = {}) {
  return new RuntimeWorkerPoolManager({
    workerPath,
    env: { MEMDA_MEMORY_PROFILE: 'small' },
    resourceGovernor: passthroughGovernor,
    logger: { log() {}, warn() {}, error() {} },
    ...options,
  });
}

test('two-class profile maps llm/llm_background to one llm child and everything else to one light child', () => {
  const manager = twoClassManager();
  assert.equal(manager._schedulerPoolKeys, 'two-class');
  const llm = manager.getDbProcessPool('llm');
  assert.strictEqual(manager.getDbProcessPool('llm_background'), llm, 'llm_background shares the llm child');
  const light = manager.getDbProcessPool('io');
  for (const key of ['task', 'embedding', 'maintenance', 'checkpoint', 'default']) {
    assert.strictEqual(manager.getDbProcessPool(key), light, `${key} maps to light`);
  }
  assert.strictEqual(manager.getDbProcessPool('something-unknown'), light, 'an unknown key maps to light');
  assert.strictEqual(manager.getDbProcessPool(), light, 'the default child is light');
  assert.notStrictEqual(llm, light);
  assert.equal(llm.poolName, 'memda-runtime:db-process:llm');
  assert.equal(light.poolName, 'memda-runtime:db-process:light');
  assert.deepEqual([...manager._dbProcessPools.keys()].sort(), ['light', 'llm'], 'exactly two children ever exist');
});

test('two-class profile: capacity follows the mapped child, so an io job is admitted by the light pool', () => {
  const manager = twoClassManager();
  manager._dbProcessPools.set('light', { getStatus: () => ({ activeCount: 1, pending: 0 }) });
  manager._dbProcessPools.set('llm', { getStatus: () => ({ activeCount: 2, pending: 0 }) });
  assert.equal(manager.getCapacityFor('ingest'), 1, 'ingest runs in the light child');
  assert.equal(manager.getCapacityFor('backfill'), 1, 'backfill (embedding) also runs in the light child');
  assert.equal(manager.getCapacityFor('think'), 0, 'think runs in the llm child');
  assert.equal(manager.getCapacityFor('skills'), 0, 'skills (llm_background) runs in the llm child');
  assert.equal(manager.getCapacityFor('scheduler'), 0);
});

test('two-class profile: the idle cadence is tracked per MAPPED key', async () => {
  let now = 1_000_000;
  const manager = twoClassManager({ now: () => now });
  const llm = manager.getDbProcessPool('llm');
  const light = manager.getDbProcessPool('io');
  for (const pool of [llm, light]) {
    pool.getStatus = () => ({ ready: true, dbConnectionOpen: true });
    pool.request = async () => ({ ok: true });
  }
  const job = (schedulerPool) => manager.request('scheduler.runJob', { jobName: 'x', schedulerPool }, { heavy: true, schedulerPool });
  assert.equal(light._idleWindowMs(), 60000, 'no job yet: one warm window');
  await job('io');
  await job('task');
  now += 30000;
  await job('io');
  assert.equal(light._idleWindowMs(), 120000, 'io and task arrivals both advance the light cadence');
  assert.equal(llm._idleWindowMs(), 60000, 'a light job does not touch the llm cadence');
  await job('llm');
  assert.equal(llm._idleWindowMs(), 60000, 'first llm job: one warm window');
  now += 30000;
  await job('llm_background');
  assert.equal(llm._idleWindowMs(), 120000, 'llm and llm_background share the llm cadence');
  assert.equal(light._idleWindowMs(), 120000);
  await manager.close();
});

test('standard profile still keeps one child per pool key (unchanged)', () => {
  const manager = new RuntimeWorkerPoolManager({
    workerPath,
    env: { MEMDA_MEMORY_PROFILE: 'standard' },
    resourceGovernor: passthroughGovernor,
    logger: { log() {}, warn() {}, error() {} },
  });
  assert.equal(manager._schedulerPoolKeys, 'per-pool');
  const llm = manager.getDbProcessPool('llm');
  const io = manager.getDbProcessPool('io');
  const def = manager.getDbProcessPool();
  assert.notStrictEqual(llm, io);
  assert.notStrictEqual(llm, def);
  assert.notStrictEqual(io, def);
  assert.equal(llm.poolName, 'memda-runtime:db-process:llm');
  assert.equal(io.poolName, 'memda-runtime:db-process:io');
  assert.deepEqual([...manager._dbProcessPools.keys()].sort(), ['default', 'io', 'llm']);
});
