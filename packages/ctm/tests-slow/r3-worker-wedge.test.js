'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const tempDb = require('../tests/helpers/temp-db');
const { waitFor } = require('../../../tools/wait-for');

// The CTM_RUN_R3_WEDGE opt-in gate is gone -- this
// literal-deadline acceptance test now lives in the non-gating tests-slow/ bench lane.
test('V-R3-4 a never-completing bulk hold is isolated and recycled within 11 seconds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r3-worker-wedge-'));
  const previous = {
    dataDir: process.env.CTM_DATA_DIR,
    devPort: process.env.DEV_CTM_PORT,
    testWedge: process.env.CTM_TEST_DB_OWNER_WEDGE,
  };
  let db = null;
  let worker = null;
  try {
    process.env.CTM_DATA_DIR = dir;
    process.env.DEV_CTM_PORT = '34691';
    process.env.CTM_TEST_DB_OWNER_WEDGE = '1';
    delete require.cache[require.resolve('../db')];
    db = require('../db');
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
    worker = createDbOwnerWorkerClient({
      dbPath: db.getDbPath(),
      // One-sided race: the client deadline is disabled
      // (lib/db-owner-worker-client.js:803 treats 0 as "no timer"), so only the
      // worker's bulk OP_DEADLINE (lib/db-owner-op-deadline.js:9) can settle the hold.
      requestTimeoutMs: 0,
      autoRecycle: false,
    });
    await assert.rejects(worker.request('testHoldWriteLock', { durationMs: 30_000 }, {
      priority: 'low', requestClass: 'bulk',
    }), { code: 'OP_DEADLINE' });

    await waitFor(() => (
      worker.getStatus().isolationRecycleCount >= 1
      && !worker.getStatus().recycling
      && worker.getStatus().ready
    ), { label: 'isolation recycle restarts the DB owner worker' });
    assert.equal(worker.getStatus().isolationRecycleCount, 1);
    assert.equal(worker.getStatus().ready, true);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previous.dataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previous.dataDir;
    if (previous.devPort === undefined) delete process.env.DEV_CTM_PORT;
    else process.env.DEV_CTM_PORT = previous.devPort;
    if (previous.testWedge === undefined) delete process.env.CTM_TEST_DB_OWNER_WEDGE;
    else process.env.CTM_TEST_DB_OWNER_WEDGE = previous.testWedge;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
