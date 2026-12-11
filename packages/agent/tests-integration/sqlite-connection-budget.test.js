'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  assertRuntimeCapacity,
  configureRuntimeStatusProvider,
  getSqliteConnectionBudgetStatus,
  maxConnections,
} = require('../lib/sqlite-connection-budget');
const brain = require('../brain');
const brainOwnerWorkerClient = require('../lib/brain-owner-worker-client');
const brainReadPoolClient = require('../lib/brain-read-pool-client');
const runtimeWorkerPoolModule = require('../lib/runtime-worker-pool');

test('SQLite connection budget defaults to the twelve-connection ceiling (one child per scheduler pool)', () => {
  assert.equal(maxConnections({}), 12);
  assert.equal(maxConnections({ MEMDA_SQLITE_MAX_CONNECTIONS: '2' }), 4);
  assert.equal(maxConnections({ MEMDA_SQLITE_MAX_CONNECTIONS: '100' }), 16);
});

function withRuntimeStatus(status, fn) {
  const restore = configureRuntimeStatusProvider(() => status);
  try {
    return fn();
  } finally {
    restore();
  }
}

test('a not-ready worker with a stale dbConnectionOpen flag is not counted against the budget', () => {
  withRuntimeStatus({
    workers: [
      { ready: true, dbConnectionOpen: true },
      { ready: false, dbConnectionOpen: true }, // retired/crashed, flag never cleared
      { ready: true, dbConnectionOpen: false },
    ],
    dbProcesses: { default: { ready: false, dbConnectionOpen: false } },
  }, () => {
    const status = getSqliteConnectionBudgetStatus();
    assert.equal(status.by_role.runtime, 1);
  });
});

test('the db-process only counts against the budget when it is live and ready', () => {
  withRuntimeStatus({
    workers: [],
    dbProcesses: { default: { ready: true, dbConnectionOpen: true } },
  }, () => {
    assert.equal(getSqliteConnectionBudgetStatus().by_role.runtime, 1);
  });
  withRuntimeStatus({
    workers: [],
    dbProcesses: { default: { ready: false, dbConnectionOpen: true } },
  }, () => {
    assert.equal(getSqliteConnectionBudgetStatus().by_role.runtime, 0);
  });
});

test('phantom reporting surfaces stale dbConnectionOpen flags on dead workers and the db-process', () => {
  withRuntimeStatus({
    workers: [
      { ready: false, dbConnectionOpen: true }, // phantom worker
      { ready: true, dbConnectionOpen: true },  // live, counted
    ],
    dbProcesses: { default: { ready: false, dbConnectionOpen: true } }, // phantom db-process
  }, () => {
    const status = getSqliteConnectionBudgetStatus();
    assert.equal(status.by_role.phantom, 2);
    assert.equal(status.by_role.runtime, 1);
    // Existing shape stays backward-compatible — no keys dropped or renamed.
    for (const key of ['open', 'max', 'available', 'over_budget', 'by_role']) {
      assert.ok(key in status, `expected ${key} in budget status`);
    }
    for (const key of ['daemon', 'owner', 'query', 'runtime']) {
      assert.ok(key in status.by_role, `expected by_role.${key}`);
    }
  });
});

test('no phantom is reported once the clearing fix leaves dbConnectionOpen false on a dead worker', () => {
  withRuntimeStatus({
    workers: [
      { ready: false, dbConnectionOpen: false }, // cleared on retire/exit
    ],
    dbProcesses: { default: { ready: false, dbConnectionOpen: false } },
  }, () => {
    const status = getSqliteConnectionBudgetStatus();
    assert.equal(status.by_role.phantom, 0);
    assert.equal(status.by_role.runtime, 0);
  });
});

test('throwing connection probes are recorded instead of looking like healthy zeros', () => {
  const originals = {
    isDbOpen: brain.isDbOpen,
    owner: brainOwnerWorkerClient.getSharedBrainOwnerClient,
    query: brainReadPoolClient.getSharedBrainReadPoolClient,
    runtime: runtimeWorkerPoolModule.getRuntimeWorkerPoolStatus,
  };
  brain.isDbOpen = () => {
    const error = new Error('brain probe unavailable');
    error.code = 'SQLITE_IOERR';
    throw error;
  };
  brainOwnerWorkerClient.getSharedBrainOwnerClient = () => ({ getStatus: () => ({ ready: false }) });
  brainReadPoolClient.getSharedBrainReadPoolClient = () => ({ getStatus: () => ({ workers: [] }) });
  runtimeWorkerPoolModule.getRuntimeWorkerPoolStatus = () => ({ workers: [], dbProcesses: {} });
  try {
    const status = getSqliteConnectionBudgetStatus();
    assert.equal(status.by_role.daemon, 0);
    assert.deepEqual(status.probe_errors.daemon, {
      code: 'SQLITE_IOERR',
      message: 'brain probe unavailable',
    });
  } finally {
    brain.isDbOpen = originals.isDbOpen;
    brainOwnerWorkerClient.getSharedBrainOwnerClient = originals.owner;
    brainReadPoolClient.getSharedBrainReadPoolClient = originals.query;
    runtimeWorkerPoolModule.getRuntimeWorkerPoolStatus = originals.runtime;
  }
});

test('runtime capacity is unknown and typed when a budget probe fails', () => {
  const original = brain.isDbOpen;
  brain.isDbOpen = () => {
    const error = new Error('budget source failed');
    error.code = 'SQLITE_CORRUPT';
    throw error;
  };
  try {
    assert.throws(
      () => assertRuntimeCapacity(1),
      (error) => {
        assert.equal(error.code, 'MEMDA_SQLITE_CONNECTION_BUDGET_UNKNOWN');
        assert.equal(error.retryAfterMs, 1000);
        assert.equal(error.status.probe_errors.daemon.code, 'SQLITE_CORRUPT');
        return true;
      },
    );
  } finally {
    brain.isDbOpen = original;
  }
});

test('nested runtime worker and DB-process probe failures make capacity unknown', () => {
  withRuntimeStatus({
    workers: [{
      slot: 2,
      ready: true,
      dbConnectionOpen: false,
      probe_errors: {
        db_connection_open: {
          code: 'MEMDA_RUNTIME_STATUS_PROBE_FAILED',
          message: 'worker brain probe failed',
        },
      },
    }],
    dbProcesses: {
      io: {
        ready: true,
        dbConnectionOpen: false,
        probe_errors: {
          db_connection_open: {
            code: 'MEMDA_DB_PROCESS_STATUS_PROBE_FAILED',
            message: 'DB process probe failed',
          },
        },
      },
    },
  }, () => {
    const status = getSqliteConnectionBudgetStatus();
    assert.deepEqual(status.probe_errors['runtime.worker.2.db_connection_open'], {
      code: 'MEMDA_RUNTIME_STATUS_PROBE_FAILED',
      message: 'worker brain probe failed',
    });
    assert.deepEqual(status.probe_errors['runtime.db_process.io.db_connection_open'], {
      code: 'MEMDA_DB_PROCESS_STATUS_PROBE_FAILED',
      message: 'DB process probe failed',
    });
    assert.throws(
      () => assertRuntimeCapacity(1),
      { code: 'MEMDA_SQLITE_CONNECTION_BUDGET_UNKNOWN' },
    );
  });
});
