'use strict';
const S = require('../state');
const createDb = require('../parts/01-create-db');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



S.test('remote command reservations use the writable owner and keyed readonly pool across restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-command-workers-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const db = createDb.freshDb(dir);
  let worker = null;
  let pool = null;
  const namespaceHash = 'a'.repeat(64);
  const payloadHash = 'b'.repeat(64);
  const entry = (commandId, overrides = {}) => ({
    namespaceHash,
    commandId,
    instanceId: 'instance-worker',
    action: 'session.read',
    sessionId: '',
    payloadHash,
    claimNonce: 'claim-worker',
    ...overrides,
  });
  const mutate = (action, args) => worker.request('runStoreMutation', { action, args }, { priority: 'urgent' });
  try {
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    const dbPath = db.getDbPath();
    const receiptTable = 'ctm_remote_command_receipts';
    const receiptsMigrationVersion = 47;
    const latestSchemaVersion = db._getMigrationLadderInfo().targetVersion;
    assert.equal(db.getSchemaVersion(), latestSchemaVersion, 'fresh cloned DB is at the canonical latest schema before receipt mutations');
    assert.ok(db.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(receiptTable));

    // Ensure only the legacy v1 table for the preservation check; the v2 table
    // is owned by the numbered v47 receipts migration, not this relay schema ensure.
    S.remoteRelayStore.ensureRemoteRelaySchema(db.getDb());
    const Database = require('better-sqlite3');
    const rawFixtureDb = new Database(dbPath);
    const legacyResultJson = JSON.stringify({ ok: true, legacy: 'preserved' });
    let legacyReceiptBefore;
    try {
      rawFixtureDb.prepare(`
        INSERT INTO ctm_remote_message_idempotency
          (message_id, device_id, message_type, result_json, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run('legacy-v1-receipt', 'legacy-device', 'instance.status', legacyResultJson, 7);
      legacyReceiptBefore = rawFixtureDb.prepare(
        'SELECT * FROM ctm_remote_message_idempotency WHERE message_id = ?',
      ).get('legacy-v1-receipt');
      rawFixtureDb.transaction(() => {
        rawFixtureDb.exec('DROP TABLE ctm_remote_command_receipts');
        rawFixtureDb.prepare("UPDATE settings SET value = ? WHERE key = 'schema_version'").run(String(receiptsMigrationVersion - 1));
      }).immediate();
    } finally {
      rawFixtureDb.close();
    }
    assert.equal(db.getSchemaVersion(), receiptsMigrationVersion - 1, 'fixture downgrade changes only its receipt table and version row');

    worker = createDb.createDbOwnerWorkerClient({ dbPath, initDb: true, requestTimeoutMs: 0 });
    await worker.start();
    assert.equal(db.getSchemaVersion(), latestSchemaVersion, 'real owner worker initDb upgrades through the canonical v47 receipts step');
    assert.ok(db.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(receiptTable));
    assert.deepEqual(db.getDb().prepare(
      'SELECT * FROM ctm_remote_message_idempotency WHERE message_id = ?',
    ).get('legacy-v1-receipt'), legacyReceiptBefore, 'the legacy v1 receipt is byte-for-byte preserved');
    pool = S.createReadPoolClient({ size: 1 });

    const equalReserves = await Promise.all([
      mutate('remoteRelay.reserveRemoteCommand', [entry('worker-command'), 10]),
      mutate('remoteRelay.reserveRemoteCommand', [entry('worker-command'), 11]),
    ]);
    assert.equal(equalReserves.filter((result) => result.acquired).length, 1);
    assert.equal(equalReserves.filter((result) => result.state === 'reserved').length, 2);
    const conflict = await mutate('remoteRelay.reserveRemoteCommand', [entry('worker-command', { payloadHash: 'c'.repeat(64) }), 12]);
    assert.equal(conflict.state, 'conflict');

    const completed = await mutate('remoteRelay.completeRemoteCommand', [entry('worker-command'), { ok: true, receipt: 'stored' }, 20]);
    assert.equal(completed.state, 'completed');
    const readCompleted = await pool.request('getRemoteCommandReceipt', {
      dbPath, namespaceHash, commandId: 'worker-command',
    });
    assert.equal(readCompleted.state, 'completed');
    assert.deepEqual(readCompleted.result, { ok: true, receipt: 'stored' });

    await mutate('remoteRelay.reserveRemoteCommand', [entry('unknown-command'), 30]);
    await mutate('remoteRelay.markRemoteCommandUnknown', [entry('unknown-command'), 'dispatch_unresolved', 31]);
    await pool.close();
    pool = null;
    assert.equal((await worker.close()).closed, 'clean');
    worker = createDb.createDbOwnerWorkerClient({ dbPath, requestTimeoutMs: 0 });
    pool = S.createReadPoolClient({ size: 1 });
    const afterRestart = await mutate('remoteRelay.reserveRemoteCommand', [entry('unknown-command'), 32]);
    assert.equal(afterRestart.state, 'unknown');
    assert.equal(afterRestart.acquired, false);
    const readUnknown = await pool.request('getRemoteCommandReceipt', {
      dbPath, namespaceHash, commandId: 'unknown-command',
    });
    assert.equal(readUnknown.state, 'unknown');

    const previousRestampFlag = process.env.CTM_OWNER_LINEAGE_RESTAMP;
    process.env.CTM_OWNER_LINEAGE_RESTAMP = '1';
    try {
      db.dbFor('instance_lineage').prepare(`
        INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at)
        VALUES (?, ?, ?, ?)
      `).run('instance-worker', 'instance-after-remint', 'receipt-provenance-test', new Date().toISOString());
      assert.equal(db.restampOwnerLineage({ currentId: 'instance-after-remint' }).ok, true);
      for (const commandId of ['worker-command', 'unknown-command']) {
        const receipt = db.getDb().prepare(
          'SELECT instance_id FROM ctm_remote_command_receipts WHERE command_id = ?',
        ).get(commandId);
        assert.equal(receipt.instance_id, 'instance-worker', 'receipt namespace records historical admission identity');
      }
    } finally {
      if (previousRestampFlag === undefined) delete process.env.CTM_OWNER_LINEAGE_RESTAMP;
      else process.env.CTM_OWNER_LINEAGE_RESTAMP = previousRestampFlag;
    }

    const largeLoneLowKey = `${'__proto__' + 'k'.repeat(70 * 1024)}\uDC00`;
    const largeKeyResult = {};
    Object.defineProperty(largeKeyResult, largeLoneLowKey, {
      value: 'key-roundtrip', enumerable: true, writable: true, configurable: true,
    });
    const roundTrips = [
      { commandId: 'wire-exact-240k', result: { value: `${'é'.repeat(122_873)}\n` } },
      { commandId: 'wire-dense-array', result: { values: Array(100_000).fill(0) } },
      { commandId: 'wire-lone-high-surrogate', result: { value: `${'x'.repeat(70 * 1024)}\uD800` } },
      { commandId: 'wire-lone-low-key', result: largeKeyResult },
    ];
    assert.equal(Buffer.byteLength(JSON.stringify(roundTrips[0].result), 'utf8'), 240 * 1024);
    for (const { result } of roundTrips.slice(1)) {
      assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 240 * 1024);
    }
    const roundTripOutcomes = [];
    for (let index = 0; index < roundTrips.length; index += 1) {
      const { commandId, result } = roundTrips[index];
      const nowMs = 100 + index * 2;
      const reserved = await mutate('remoteRelay.reserveRemoteCommand', [entry(commandId), nowMs]);
      assert.equal(reserved.acquired, true, `${commandId} is reserved by the real owner worker`);
      const completedReceipt = await mutate('remoteRelay.completeRemoteCommand', [entry(commandId), result, nowMs + 1]);
      let readReceipt = null;
      let readError = null;
      try {
        readReceipt = await pool.request('getRemoteCommandReceipt', { dbPath, namespaceHash, commandId });
      } catch (error) {
        readError = error?.code || error?.name || 'read_failed';
      }
      roundTripOutcomes.push({
        commandId,
        completionState: completedReceipt.state,
        exactResult: !!readReceipt && S.isDeepStrictEqual(readReceipt.result, result),
        readError,
      });
    }
    assert.deepEqual(roundTripOutcomes, roundTrips.map(({ commandId }) => ({
      commandId, completionState: 'completed', exactResult: true, readError: null,
    })));
    assert.equal(({}).keyValue, undefined, 'large receipt keys cannot mutate Object.prototype');

    const table = 'ctm_remote_command_receipts';
    assert.equal(S.dbDomains.domainForTable(table), 'core');
    assert.equal(S.dbDomains.isBaseResidentTable(table), true);
    const base = db.getDb();
    assert.equal(db.dbFor(table), base);
    assert.ok(base.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
    await assert.rejects(mutate('remoteRelay.notAStoreMethod', []));
  } finally {
    if (pool) await pool.close();
    try { if (worker) await worker.close(); } catch {}
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


S.test('sync replica cleanup uses the owner retry boundary after transaction rollback', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sync-replica-retry-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  let worker;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    const workerPath = path.join(dir, 'sync-replica-retry-worker.js');
    fs.writeFileSync(workerPath, `
      'use strict';
      const assert = require('node:assert/strict');
      const db = require(${JSON.stringify(path.resolve(S.__dirname, '..', 'db.js'))});
      const bookkeepingCount = (d, id) => [
        d.prepare("SELECT count(*) AS n FROM synced_entities WHERE entity_id = ?").get(id).n,
        d.prepare("SELECT count(*) AS n FROM sync_id_map WHERE origin_entity_id = ?").get(id).n,
        d.prepare("SELECT count(*) AS n FROM sync_outbox WHERE entity_id = ?").get(id).n,
      ];
      function collect(control) {
        const attempts = Atomics.add(new Int32Array(control.counts), 0, 1) + 1;
        const d = db.getDomainDb('core');
        assert.equal(d.inTransaction, false, 'retry must begin after the preceding transaction unwound');
        if (attempts === 1) {
          d.prepare("INSERT INTO synced_entities (entity_type, entity_id, origin_instance_id, current_owner_instance_id) VALUES ('ctm_session', ?, 'retry-peer', 'retry-peer')").run(control.id);
          d.prepare("INSERT INTO sync_id_map (entity_type, origin_instance_id, origin_entity_id, local_entity_id) VALUES ('ctm_session', 'retry-peer', ?, ?)").run(control.id, control.id);
          d.prepare("INSERT INTO sync_outbox (operation_id, entity_type, entity_id, op) VALUES (?, 'ctm_session', ?, 'upsert')").run(control.id, control.id);
        }
        assert.deepEqual(bookkeepingCount(d, control.id), [1, 1, 1], 'retry tombstones survive every failed attempt');
        const resolve = (table) => {
          let code;
          if (table === 'ctm_runtime_events' && (control.mode !== 'transient' || attempts === 1)) {
            code = control.mode === 'hard' ? 'SQLITE_READONLY' : 'SQLITE_WRITE_LOCK_BUSY';
          }
          if (table === 'runtime_tasks' && control.mode === 'mixed') code = 'SQLITE_READONLY';
          if (code) return { prepare: () => ({ run: () => { throw Object.assign(new Error('injected delete failure'), { code }); } }) };
          return db.dbFor(table);
        };
        try {
          d.transaction(() => db._discardStaleSessionReplicaOnHandle(d, control.id, 'retry-peer', {
            dbForTable: resolve, localInstanceId: 'retry-local',
          }))();
        } catch (error) {
          assert.equal(d.inTransaction, false, 'the aggregate escapes only after rollback');
          assert.equal(error.code, 'CTM_SYNC_REPLICA_DELETE_RETRY');
          assert.deepEqual(bookkeepingCount(d, control.id), [1, 1, 1]);
          throw error;
        }
        return { attempts, remaining: bookkeepingCount(d, control.id) };
      }
      const originalMutation = db.runDbOwnerMutationAction;
      db.runDbOwnerMutationAction = (action, args) => {
        if (args[0]?.retryFixture === true) return collect(args[0]);
        return originalMutation(action, args);
      };
      const originalPurge = db.applySyncPurgeCommand;
      db.applySyncPurgeCommand = (payload) => payload.retryFixture === true ? collect(payload) : originalPurge(payload);
      require(${JSON.stringify(path.resolve(S.__dirname, '..', 'workers', 'db-owner-worker.js'))});
    `);
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), workerPath, requestTimeoutMs: 0 });
    await worker.start();
    const cases = [
      { name: 'snapshot transient', op: 'runDbMutation', action: 'applySyncSnapshot', mode: 'transient', calls: 2 },
      { name: 'purge mutation transient', op: 'runDbMutation', action: 'applySyncPurgeCommand', mode: 'transient', calls: 2 },
      { name: 'direct purge transient', op: 'applySyncPurgeCommand', mode: 'transient', calls: 2 },
      { name: 'bounded exhaustion', op: 'runDbMutation', action: 'applySyncSnapshot', mode: 'exhausted', calls: 4 },
      { name: 'hard failure', op: 'runDbMutation', action: 'applySyncSnapshot', mode: 'hard', calls: 1 },
      { name: 'mixed failure', op: 'runDbMutation', action: 'applySyncSnapshot', mode: 'mixed', calls: 1 },
      { name: 'unrelated mutation', op: 'runDbMutation', action: 'commitConversationBatchV2', mode: 'exhausted', calls: 1 },
    ];
    for (const [index, entry] of cases.entries()) {
      await t.test(entry.name, async () => {
        const counts = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
        const control = { retryFixture: true, counts, id: 'sync-retry-' + index, mode: entry.mode };
        const payload = entry.op === 'runDbMutation' ? { action: entry.action, args: [control] } : control;
        if (entry.mode === 'transient') {
          const result = await worker.request(entry.op, payload);
          assert.equal(result.attempts, entry.calls);
          assert.deepEqual(result.remaining, [0, 0, 0]);
        } else {
          await assert.rejects(worker.request(entry.op, payload), { code: 'CTM_SYNC_REPLICA_DELETE_RETRY' });
        }
        assert.equal(Atomics.load(new Int32Array(counts), 0), entry.calls);
      });
    }
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown after the assertions */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: the isolated clone is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
// ── maintenance-role client ──────────────────────────────────
// Client-unit coverage for the `role` option: a maintenance-role client drives the SAME dbPath as
// the interactive client but must never become the client requestOnActiveDbOwner() dispatches to.
S.test('role is validated and defaults to "interactive"', () => {
  assert.throws(
    () => createDb.createDbOwnerWorkerClient({ dbPath: '/data/core.db', role: 'bogus' }),
    (err) => err instanceof TypeError && /role must be interactive or maintenance/.test(err.message),
    'an unknown role is a TypeError',
  );
  assert.equal(createDb.createDbOwnerWorkerClient({ dbPath: '/data/core.db' }).role, 'interactive', 'role defaults to interactive');
  assert.equal(createDb.createDbOwnerWorkerClient({ dbPath: '/data/core.db', role: 'maintenance' }).role, 'maintenance');
});

S.test('a [db-owner-timeout] line names the client role', () => {
  const lines = [];
  const maintenance = createDb.createDbOwnerWorkerClient({
    dbPath: '/data/core.db', role: 'maintenance',
    logger: { warn: (m) => lines.push(String(m)), log() {}, error() {} },
  });
  maintenance._logTimeoutOccupant({ op: 'runDbMutation', payload: { action: 'upsertRuntimeApproval' }, waitedMs: 1000 });
  assert.match(lines[0], /^\[db-owner-timeout\] writer=core role=maintenance op=runDbMutation action=upsertRuntimeApproval /);

  const interactiveLines = [];
  const interactive = createDb.createDbOwnerWorkerClient({
    dbPath: '/data/core.db',
    logger: { warn: (m) => interactiveLines.push(String(m)), log() {}, error() {} },
  });
  interactive._logTimeoutOccupant({ op: 'drain', payload: {}, waitedMs: 1000 });
  assert.match(interactiveLines[0], /^\[db-owner-timeout\] writer=core role=interactive op=drain /);
});

S.test('the maintenance worker client is constructed with role "maintenance"', () => {
  const serverState = require('../../../server/state');
  const pdbOwner = require('../../../server/parts/05-db-owner');
  const saved = {
    enabled: serverState.CTM_DB_OWNER_WORKER_ENABLED,
    dbModule: serverState.dbModule,
    create: serverState.createDbOwnerWorkerClient,
    worker: serverState._ctmDbMaintenanceWorker,
    errorSink: serverState.errorSink,
  };
  const calls = [];
  try {
    serverState.CTM_DB_OWNER_WORKER_ENABLED = true;
    serverState.dbModule = { getDbPath: () => '/data/task-manager.db' };
    serverState.errorSink = { note() {} };
    serverState._ctmDbMaintenanceWorker = null;
    serverState.createDbOwnerWorkerClient = (opts) => { calls.push(opts); return { opts }; };
    const client = pdbOwner._getCtmDbMaintenanceWorkerClient();
    assert.equal(calls.length, 1, 'exactly one maintenance client is constructed');
    assert.equal(calls[0].role, 'maintenance', 'the maintenance client is constructed with role:"maintenance"');
    assert.equal(calls[0].dbPath, '/data/task-manager.db');
    assert.equal(client.opts.role, 'maintenance');
  } finally {
    serverState.CTM_DB_OWNER_WORKER_ENABLED = saved.enabled;
    serverState.dbModule = saved.dbModule;
    serverState.createDbOwnerWorkerClient = saved.create;
    serverState._ctmDbMaintenanceWorker = saved.worker;
    serverState.errorSink = saved.errorSink;
  }
});
