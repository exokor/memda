'use strict';
const S = require('../state');
const createDb = require('../parts/01-create-db');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



{ const __split_t = require('node:test'); S.test = __split_t.test; S.mock = __split_t.mock; S.after = __split_t.after; }




{ const __split_t = require('node:util'); S.isDeepStrictEqual = __split_t.isDeepStrictEqual; }

{ const __split_t = require('../../../lib/db-owner-worker-client'); S.createDbOwnerWorkerClientUntracked = __split_t.createDbOwnerWorkerClient; S.requestOnActiveDbOwner = __split_t.requestOnActiveDbOwner; }
{ const __split_t = require('../../../lib/read-pool-client'); S.createReadPoolClient = __split_t.createReadPoolClient; }
{ const __split_t = require('../../../lib/db-owner-heartbeat'); S.opIdForName = __split_t.opIdForName; }
S.dbDomains = require('../../../lib/db-domains');
S.remoteRelayStore = require('../../../lib/remote-relay-store');
S.rowCursors = require('../../../lib/row-cursor-registry');
S.tempDb = require('../../../tests/helpers/temp-db');
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }

// Real-worker happy paths pass requestTimeoutMs: 0, which disables the client deadline
// (lib/db-owner-worker-client.js:802-810 arms the timer only when timeoutMs > 0), and
// teardown close() uses the production close budget (DEFAULT_CLOSE_TIMEOUT_MS,
// lib/db-owner-worker-client.js:129/231/1017). A hang is owned by the tier hang guard.

// A close() that returns closed:'timed_out' or 'post_failed' deliberately does NOT terminate the
// worker thread (production exits by SIGKILL). Tests that drive those closes would leave the
// thread alive and keep the test process from exiting, so every client built here is tracked and
// its underlying Worker is terminated in the file-level teardown.
S.trackedWorkers = new Set();
S.after(async () => {
  for (const w of S.trackedWorkers) {
    if (w && typeof w.terminate === 'function') {
      try { await w.terminate(); } catch { /* expected: worker already exited or terminated */ }
    }
  }
  S.trackedWorkers.clear();
});

S.test('DB owner worker rejects incremental imports outside the cooperative dispatch envelope', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-coop-guard-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });

    await assert.rejects(
      worker.request('runIncrementalConversationImport', {
        budgetMs: 0,
        cooperative: true,
      }, { cooperativeSlice: true, priority: 'low' }),
      /cooperative scheduler/,
    );
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('maintenance capacity is accounted against the low lane', () => {
  const worker = createDb.createDbOwnerWorkerClient({ dbPath: '/tmp/r3-maintenance-capacity.db' });
  worker._status.queueDepths = { urgent: 0, high: 0, low: 1 };
  worker._status.queueCapacities = { urgent: 1, high: 1, low: 1 };
  assert.equal(worker.poolHasCapacity('maintenance'), false);
  assert.equal(worker.poolHasCapacity('interactive'), true);
});

// The timed-out-request record (_timedOut) never grows past 256 entries, no matter how
// many requests time out — a wedged worker must not accumulate an unbounded bookkeeping map.
S.test('_timedOut is bounded to 256 entries across 300 timeouts', () => {
  const worker = createDb.createDbOwnerWorkerClient({ dbPath: '/tmp/db-owner-timedout-bound.db' });
  for (let i = 0; i < 300; i += 1) {
    worker._recordTimedOut(i + 1, { op: 'drain', action: '-', enqueuedAt: i, timedOutAt: i });
  }
  assert.equal(worker._timedOut.size, 256, '_timedOut is capped at 256 entries');
  // Oldest evicted first: the sole survivors are the most recent 256 ids (45..300).
  assert.equal(worker._timedOut.has(1), false, 'the oldest entry is evicted first');
  assert.equal(worker._timedOut.has(300), true, 'the newest entry is retained');
  assert.equal(worker._timedOut.has(44), false);
  assert.equal(worker._timedOut.has(45), true);
});

// The writer label is derived from the file the client drives — no server.js plumbing.
S.test('writer label is derived from the db file (base/core/telemetry)', () => {
  assert.equal(
    createDb.createDbOwnerWorkerClient({ dbPath: '/data/task-manager.db' }).writer, 'base');
  assert.equal(
    createDb.createDbOwnerWorkerClient({ dbPath: '/data/core.db' }).writer, 'core');
  assert.equal(
    createDb.createDbOwnerWorkerClient({ dbPath: '/data/telemetry.db' }).writer, 'telemetry');
  assert.equal(
    createDb.createDbOwnerWorkerClient({ dbPath: '/data/core.db', writer: 'explicit' }).writer, 'explicit',
    'an explicit option wins over path derivation');
});

// A response arriving after the request timed out logs [db-owner-late] with the
// op/action/service/late-by fields; a response for a live request logs nothing.
S.test('a late response for a timed-out request logs [db-owner-late] once', () => {
  const lines = [];
  const worker = createDb.createDbOwnerWorkerClient({
    dbPath: '/data/task-manager.db',
    logger: { warn: (m) => lines.push(String(m)), log() {}, error() {} },
  });
  const enqueuedAt = Date.now() - 40;
  const timedOutAt = Date.now() - 10;
  worker._recordTimedOut(7, {
    op: 'runDbMutation', action: 'upsertRuntimeApproval', enqueuedAt, startedAt: enqueuedAt + 5, timedOutAt,
  });
  worker._logLateCompletion({ requestId: 7, result: {} });
  worker._logLateCompletion({ requestId: 7, result: {} }); // must not log twice — record consumed

  const late = lines.filter((l) => l.startsWith('[db-owner-late]'));
  assert.equal(late.length, 1, 'exactly one late line per timed-out request');
  assert.match(late[0],
    /^\[db-owner-late\] writer=base op=runDbMutation action=upsertRuntimeApproval serviceMs=\d+ queueMs=\d+ lateByMs=\d+ result=ok started=1$/);
  // serviceMs is measured from the worker 'started' stamp; queueMs from enqueue→start.
  const service = Number(late[0].match(/serviceMs=(\d+)/)[1]);
  const queue = Number(late[0].match(/queueMs=(\d+)/)[1]);
  assert.ok(service >= 10, `serviceMs ${service} reflects that the op ran for the whole late window`);
  assert.equal(queue, 5);

  // An error response reports its code, still once.
  lines.length = 0;
  worker._recordTimedOut(8, { op: 'drain', action: '-', enqueuedAt: Date.now(), startedAt: 0, timedOutAt: Date.now() });
  worker._logLateCompletion({ requestId: 8, error: { code: 'CTM_DB_OWNER_REQUEST_CANCELLED' } });
  assert.match(lines[0], /result=error:CTM_DB_OWNER_REQUEST_CANCELLED$/);

  // A response for a request that never timed out logs nothing.
  lines.length = 0;
  worker._logLateCompletion({ requestId: 999, result: {} });
  assert.equal(lines.length, 0);
});

// On a timeout the occupant is read from the SharedArrayBuffer heartbeat (the
// loop-independent channel) and named — this is the exact evidence a postMessage round-trip
// cannot produce while the worker loop is synchronously blocked.
S.test('a timeout names the heartbeat occupant and its age', () => {
  const lines = [];
  const worker = createDb.createDbOwnerWorkerClient({
    dbPath: '/data/core.db',
    logger: { warn: (m) => lines.push(String(m)), log() {}, error() {} },
  });
  // The worker is busy on a synchronous op: the heartbeat reports opId=testSyncBusyWait.
  worker._heartbeat.beat(S.opIdForName('testSyncBusyWait'));
  worker._logTimeoutOccupant({ op: 'runDbMutation', payload: { action: 'upsertRuntimeApproval' }, waitedMs: 10_000 });
  assert.equal(lines.length, 1);
  assert.match(lines[0],
    /^\[db-owner-timeout\] writer=core role=interactive op=runDbMutation action=upsertRuntimeApproval waitedMs=10000 occupant=testSyncBusyWait occupantAgeMs=\d+$/);

  // A never-written / idle heartbeat reports occupant=idle and no age.
  lines.length = 0;
  const idleWorker = createDb.createDbOwnerWorkerClient({
    dbPath: '/data/task-manager.db',
    logger: { warn: (m) => lines.push(String(m)), log() {}, error() {} },
  });
  idleWorker._heartbeat.clear(); // worker booted and is idle
  idleWorker._logTimeoutOccupant({ op: 'drain', payload: {}, waitedMs: 5_000 });
  assert.match(lines[0], /occupant=idle occupantAgeMs=-$/);
});

// On recycle, the pending burst is attributed by op BEFORE it is rejected.
S.test('recycle logs pending request counts by op before rejecting them', () => {
  const lines = [];
  const worker = createDb.createDbOwnerWorkerClient({
    dbPath: '/data/task-manager.db',
    logger: { warn: (m) => lines.push(String(m)), log() {}, error() {} },
  });
  worker._pending.set(1, { op: 'addSessionDiagnostic' });
  worker._pending.set(2, { op: 'addSessionDiagnostic' });
  worker._pending.set(3, { op: 'drain' });
  worker._logRecyclePending();
  assert.equal(lines.length, 1);
  assert.match(lines[0],
    /^\[db-owner-recycle-pending\] writer=base total=3 byOp=addSessionDiagnostic:2,drain:1$/);
});

// The case ("a parked high-priority bulk delta does not block a ready interactive
// mutation") was deleted as a recurring load flake: `DB owner worker request timed out:
// applyTranscriptDelta` at the 15 s client deadline, not reproducible with 7 concurrent
// copies under host load. The scheduler semantics it exercised are unit-tested without a
// live worker in tests/db-owner-task-queue.test.js ("deferred bulk work cannot head-of-line
// block ready interactive work", "requeues parked bulk work at the front of its lane") and
// tests/r3-worker-policies.test.js (admission hysteresis).

S.test('DB owner worker loads media dedupe and draft registries off the main thread', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-media-registry-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    db.dbFor('media_upload_requests').prepare(`INSERT INTO media_upload_requests
      (request_id, content_hash, result_json) VALUES (?, ?, ?)`)
      .run('request-1', 'hash-1', JSON.stringify({ filename: 'one.png' }));
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    const result = await worker.request('loadMediaStoreRegistry', {}, {
      priority: 'low', requestClass: 'background',
    });
    assert.deepEqual(result.uploadRequests, [{
      requestId: 'request-1', hash: 'hash-1', result: { filename: 'one.png' },
    }]);
    assert.deepEqual(result.drafts, []);
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('DB owner worker appendScrollbackBatch is a safe no-op (scrollback is file-based, table dropped in v10)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-scrollback-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    // Schema v10 dropped scrollback_log; scrollback now persists to per-session
    // snapshot files. The worker op + db API remain but must no-op safely (the
    // table is gone) and never throw or persist DB rows.
    assert.equal(!!db.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scrollback_log'").get(), false);

    const before = db.getOwnerWriteQueueStatus();
    await assert.doesNotReject(() => worker.request('appendScrollbackBatch', {
      sessionId: 'worker-scrollback',
      chunks: [{ seq: 0, data: 'hello' }, { seq: 1, data: ' world' }],
    }));
    assert.deepEqual(db.loadScrollback('worker-scrollback'), [], 'nothing persisted to the DB');
    assert.equal(db.getOwnerWriteQueueStatus().enqueued, before.enqueued, 'primary owner queue untouched');
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('DB owner worker persists model and title selections in one batch op', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-model-sync-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    db.upsertSession('model-sync-session', {
      agentSessionId: 'model-sync-agent',
      provider: 'codex',
      title: 'Codex',
      model: 'gpt-5.3-codex',
    });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    await worker.start();

    const result = await S.requestOnActiveDbOwner(db.getDbPath(), 'persistModelSelections', {
      generation: 7,
      intents: [{
        id: 'model-sync-session',
        generation: 7,
        capturedSignature: 'signature-7',
        agentType: 'codex',
        agentSessionId: 'model-sync-agent',
        modelProvider: 'openai',
        modelId: 'gpt-5.5',
        liveLabel: 'Codex',
        title: 'Worker title',
      }],
    });

    assert.equal(result.entries.length, 1);
    assert.equal(result.generation, 7);
    assert.equal(result.entries[0].generation, 7);
    assert.equal(result.entries[0].capturedSignature, 'signature-7');
    assert.equal(result.entries[0].modelPersisted, true);
    assert.equal(result.entries[0].titleApplied, true);
    assert.equal(db.getAgentSession('model-sync-agent').model, 'gpt-5.5');
    assert.equal(db.getSessionTitleNew('model-sync-session').title, 'Worker title');
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('delegate preference facade routes writes through named owner actions and keeps bounded reads local', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-delegate-pref-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  let ownerClient = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    await worker.start();
    delete S.__require.cache[S.__require.resolve('../db-owner-client')];
    ownerClient = require('../../../db-owner-client');
    const actions = [];
    ownerClient.configureOwnerMutations((action, args, options) => {
      actions.push(action);
      return worker.request('runDbMutation', {
        sessionId: 'delegate-pref-owner-session', action, args,
      }, options);
    });

    const facade = ownerClient.delegatePrefMirror;
    assert.equal(Object.isFrozen(facade), true);
    assert.equal(Object.hasOwn(facade, 'raw'), false, 'the facade does not expose the mutable raw store');
    const mirrored = await facade.upsertFromLadder('claude', 'delegate-pref-owner-session', [
      { rung: 'session', value: { lane: 'routed', model: 'model-a', route_id: 'route-a' } },
      { rung: 'default', value: { lane: 'native', model: 'model-default' } },
    ]);
    assert.deepEqual(mirrored, { upserted: 2, deleted: 0 });
    assert.equal(facade.fold({ ctmSessionId: 'delegate-pref-owner-session', agent: 'claude' }).effective.model, 'model-a');

    const launch = await facade.setLaunch({
      ctmSessionId: 'delegate-pref-owner-session', agent: 'claude', kind: 'routed', model: 'model-a',
      source: 'stored', origin: 'user', routeId: 'route-a', processGeneration: 7,
      harness: 'claude-code', providerThreadId: null, launchedAt: '2026-10-14T00:00:00.000Z',
    });
    assert.equal(launch.process_generation, 7);
    assert.equal(launch.provider_thread_id, null);
    assert.equal(facade.getLaunch('delegate-pref-owner-session').harness, 'claude-code');
    await assert.rejects(facade.setLaunch({
      ctmSessionId: 'delegate-pref-owner-session', agent: 'claude', kind: 'native', model: 'stale',
      processGeneration: 6, harness: 'claude-code', providerThreadId: null,
    }), { code: 'DELEGATE_LAUNCH_STALE_GENERATION' });
    const deleted = await facade.deleteOwnedLaunch({
      ctmSessionId: 'delegate-pref-owner-session', processGeneration: 7,
      harness: 'claude-code', providerThreadId: null,
    });
    assert.equal(deleted.deleted, 1);
    assert.ok(facade.fold({ ctmSessionId: 'delegate-pref-owner-session', agent: 'claude' }),
      'exact launch deletion keeps stored preference intent unless final retirement is requested');
    assert.deepEqual(actions, [
      'upsertDelegatePrefMirrorFromLadder', 'setSessionSubagentPickLaunch', 'setSessionSubagentPickLaunch',
      'deleteOwnedSessionSubagentPickLaunch',
    ]);

    // The applied
    // native effort rides in the SAME input object the named owner action forwards -- through the
    // real worker -- and the store's null/''/token semantics, owner fence and validation all hold
    // across that boundary.
    const effortSession = 'delegate-pref-effort-session';
    const effortInput = {
      ctmSessionId: effortSession, agent: 'codex', kind: 'native', model: 'gpt-6-luna',
      source: 'session', origin: 'memda', processGeneration: 8, harness: 'codex-cli', providerThreadId: 'thread-effort',
    };
    const effortRow = await facade.setLaunch({ ...effortInput, effort: 'high' });
    assert.equal(effortRow.effort, 'high', 'a known applied effort round-trips through the owner action');
    assert.equal(effortRow.process_generation, 8);
    assert.equal(facade.getLaunch(effortSession).effort, 'high');
    assert.equal(facade.getLaunch(effortSession).ctm_session_id, effortSession);
    // '' (a KNOWN 'no role effort override') is a different claim from null (unknown) and survives it.
    assert.equal((await facade.setLaunch({ ...effortInput, effort: '' })).effort, '');
    assert.equal(facade.getLaunch(effortSession).effort, '');
    // A stale generation/thread writes neither the effort nor anything else.
    await assert.rejects(facade.setLaunch({ ...effortInput, effort: 'low', processGeneration: 7 }),
      { code: 'DELEGATE_LAUNCH_STALE_GENERATION' });
    await assert.rejects(facade.setLaunch({ ...effortInput, effort: 'low', providerThreadId: 'thread-other' }),
      { code: 'DELEGATE_LAUNCH_OWNER_CONFLICT' });
    assert.equal(facade.getLaunch(effortSession).effort, '', 'the stored effort is untouched by a refused write');
    // A malformed effort is refused by the store (the owner boundary preserves the message).
    await assert.rejects(facade.setLaunch({ ...effortInput, effort: 'HIGH' }),
      (error) => /effort must be null/.test(String(error && error.message)));
    assert.equal(facade.getLaunch(effortSession).effort, '');
    // The exact owner delete removes the whole row, effort included; a mismatched thread does not.
    assert.equal((await facade.deleteOwnedLaunch({ ctmSessionId: effortSession, processGeneration: 8,
      harness: 'codex-cli', providerThreadId: 'thread-other' })).deleted, 0);
    assert.equal(facade.getLaunch(effortSession).effort, '');
    assert.equal((await facade.deleteOwnedLaunch({ ctmSessionId: effortSession, processGeneration: 8,
      harness: 'codex-cli', providerThreadId: 'thread-effort' })).deleted, 1);
    assert.equal(facade.getLaunch(effortSession), null);
    assert.deepEqual(actions, [
      'upsertDelegatePrefMirrorFromLadder', 'setSessionSubagentPickLaunch', 'setSessionSubagentPickLaunch',
      'deleteOwnedSessionSubagentPickLaunch', 'setSessionSubagentPickLaunch', 'setSessionSubagentPickLaunch',
      'setSessionSubagentPickLaunch', 'setSessionSubagentPickLaunch', 'setSessionSubagentPickLaunch',
      'deleteOwnedSessionSubagentPickLaunch', 'deleteOwnedSessionSubagentPickLaunch',
    ]);
  } finally {
    if (ownerClient) ownerClient.configureOwnerMutations(null);
    try { if (worker) await worker.close(); } catch { /* best-effort teardown */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort teardown */ }
    delete S.__require.cache[S.__require.resolve('../db-owner-client')];
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('best-effort ops (addApprovalObservation) are skipped without enqueuing while the worker is degraded', async () => {
  // Regression for the boot-storm freeze: the 17-session scrollback replay floods the
  // single db-owner worker with addApprovalObservation diagnostic writes that contend on
  // a cold WAL on a synced volume → the worker degrades ("last op: addApprovalObservation") → reads
  // + interactive writes fall back to the main thread → multi-second freezes. The fix
  // enqueues addApprovalObservation with { bestEffort: true } so a DEGRADED worker drops it
  // fast (no enqueue, no timeout) instead of accumulating stale work that deepens the wedge.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-besteffort-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });

    const obs = { sessionId: 's', providerId: 'p', policyDecision: 'detected', gateReason: 'x' };

    // Simulate the degraded window the worker enters after consecutive timeouts.
    worker._degradedUntil = Date.now() + 5000;
    assert.equal(worker.isDegraded(), true);
    await assert.rejects(
      () => worker.request('addApprovalObservation', obs, { bestEffort: true }),
      (err) => err && err.code === 'CTM_DB_OWNER_WORKER_DEGRADED',
      'best-effort op is skipped with the degraded code (server drops it, no main-thread fallback)'
    );

    // Clearing the degraded window lets the same best-effort op reach the worker and write.
    worker._degradedUntil = 0;
    const res = await worker.request('addApprovalObservation', obs, { bestEffort: true });
    assert.equal(typeof res.id, 'number', 'best-effort op runs normally when the worker is healthy');
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('a priority:low request threads through the worker and runs normally (two-lane scheduler)', async () => {
  // Phase 1 wiring smoke test: the conversation-import sweep dispatches with
  // { priority: 'low' } so it sits in the worker's low lane behind interactive
  // writes. Prove the new field reaches the worker without breaking the op path,
  // and that the worker now reports the per-lane pending counters.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-priority-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });

    // A low-priority op completes exactly like a default (high) one.
    const obs = { sessionId: 's', providerId: 'p', policyDecision: 'detected', gateReason: 'x' };
    const res = await worker.request('addApprovalObservation', obs, { priority: 'low' });
    assert.equal(typeof res.id, 'number', 'low-priority op runs to completion');

    // The worker pushes status after each pump; the client now surfaces per-lane
    // pending counters (drained → both 0), proving the two-lane scheduler is live.
    const clientStatus = worker.getStatus();
    assert.equal(clientStatus.pendingHigh, 0, 'per-lane high counter exposed and drained');
    assert.equal(clientStatus.pendingLow, 0, 'per-lane low counter exposed and drained');
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('client deadlines cancel queued DB-owner work through a shared token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-cancel-protocol-'));
  const workerPath = path.join(dir, 'cancel-worker.js');
  let worker = null;
  try {
    fs.writeFileSync(workerPath, `
      const { parentPort } = require('node:worker_threads');
      let active = null;
      parentPort.postMessage({ type: 'ready', status: {} });
      parentPort.on('message', (msg) => {
        if (msg.type === 'request') {
          active = msg;
          parentPort.postMessage({ type: 'status', status: {
            deadlineSeen: Number(msg.deadline) > Date.now(),
            requestClassSeen: msg.requestClass === 'background',
            coalesceKeySeen: msg.coalesceKey === 'session:s1',
          }});
        } else if (msg.type === 'cancel') {
          const cancelled = active && active.cancelBuffer
            ? Atomics.load(new Int32Array(active.cancelBuffer), 0)
            : 0;
          parentPort.postMessage({ type: 'status', status: { cancelObserved: cancelled } });
          parentPort.postMessage({ type: 'response', requestId: msg.requestId, error: {
            message: 'cancelled', code: 'CTM_DB_OWNER_REQUEST_CANCELLED'
          }});
        } else if (msg.type === 'close') {
          parentPort.postMessage({ type: 'closed' });
          parentPort.close();
        }
      });
    `);
    // The fake worker answers a request only after the client's cancel, so the request
    // deadline below is a one-sided race: the timeout is the subject, never a guess about
    // host speed. The fake also answers `close`, so teardown needs no close budget.
    worker = createDb.createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'unused.db'),
      workerPath,
    });
    await assert.rejects(
      worker.request('drain', {}, {
        timeoutMs: 2000, /* timing-keep: the deadline under test; the fake never answers before cancel */
        priority: 'low',
        requestClass: 'background',
        coalesceKey: 'session:s1',
      }),
      /timed out/,
    );
    await S.waitFor(() => worker.getStatus().cancelObserved === 1, {
      label: 'the fake worker never reported the shared cancellation token',
    });
    const status = worker.getStatus();
    assert.equal(status.deadlineSeen, true);
    assert.equal(status.requestClassSeen, true);
    assert.equal(status.coalesceKeySeen, true);
    assert.equal(status.cancelObserved, 1, 'timeout flips shared cancellation before cancel message');
  } finally {
    try { if (worker) await worker.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('flag-gated recycle invalidates in-flight cursors, rejects retryably, and respawns', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-recycle-'));
  const workerPath = path.join(dir, 'recycle-worker.js');
  let worker = null;
  try {
    fs.writeFileSync(workerPath, `
      const { parentPort } = require('node:worker_threads');
      parentPort.postMessage({ type: 'ready' });
      parentPort.on('message', (msg) => {
        if (msg.type === 'request') parentPort.postMessage({ type: 'recycle', reason: 'deadline-threshold' });
        else if (msg.type === 'close') {
          parentPort.postMessage({ type: 'closed' });
          parentPort.close();
        }
      });
    `);
    S.rowCursors.clear();
    S.rowCursors.publish('recycle-session', { ctmSessionId: 'recycle-session', rowCount: 1 });
    const invalidated = [];
    worker = createDb.createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'task-manager.db'),
      workerPath,
      autoRecycle: true,
      requestTimeoutMs: 0,
      onCursorInvalidated: (ids) => invalidated.push(ids),
    });
    await assert.rejects(
      () => worker.request('runDbMutation', createDb.commitDeltaPayload('recycle-session')),
      (err) => err && err.code === 'CTM_DB_OWNER_WORKER_RECYCLED' && err.retryable === true,
    );
    await S.waitFor(() => !worker.getStatus().recycling, { label: 'the worker recycle never finished' });
    assert.equal(S.rowCursors.get('recycle-session'), null);
    assert.deepEqual(invalidated, [['recycle-session']]);
    assert.equal(worker.getStatus().recycleCount, 1);
    assert.equal(worker.getStatus().ready, true, 'client is ready for caller retry after recycle');
  } finally {
    try { if (worker) await worker.close(); } catch {}
    S.rowCursors.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('deadline isolation recycle is mandatory, preserves completed writes, invalidates cursors, and resumes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-isolation-recycle-'));
  const workerPath = path.join(dir, 'isolation-worker.js');
  const dbPath = path.join(dir, 'isolation.db');
  const lateMarker = `${dbPath}.late`;
  const completedMarker = `${dbPath}.completed`;
  const deadlineMarker = `${dbPath}.deadline`;
  const resumedMarker = `${dbPath}.resumed`;
  const invalidated = [];
  let worker = null;
  try {
    fs.writeFileSync(workerPath, `
      const fs = require('node:fs');
      const { parentPort, workerData } = require('node:worker_threads');
      parentPort.postMessage({ type: 'ready' });
      parentPort.on('message', (msg) => {
        if (msg.type === 'request') {
          if (!fs.existsSync(workerData.dbPath + '.completed')) {
            fs.writeFileSync(workerData.dbPath + '.completed', 'durable');
            parentPort.postMessage({ type: 'response', requestId: msg.requestId, result: { completed: true } });
            return;
          }
          if (fs.existsSync(workerData.dbPath + '.deadline')) {
            fs.writeFileSync(workerData.dbPath + '.resumed', 'durable');
            parentPort.postMessage({ type: 'response', requestId: msg.requestId, result: { resumed: true } });
            return;
          }
          fs.writeFileSync(workerData.dbPath + '.deadline', 'seen');
          parentPort.postMessage({ type: 'response', requestId: msg.requestId, error: {
            message: 'deadline', code: 'OP_DEADLINE'
          }});
          parentPort.postMessage({ type: 'isolation-recycle', reason: 'test deadline' });
        } else if (msg.type === 'late') {
          // The late side effect a surviving (un-terminated) worker would perform; the test
          // posts 'late' to this thread only after it observed the thread's exit.
          fs.writeFileSync(workerData.dbPath + '.late', 'unsafe');
        } else if (msg.type === 'close') {
          parentPort.postMessage({ type: 'closed' });
          parentPort.close();
        }
      });
    `);
    S.rowCursors.clear();
    S.rowCursors.publish('isolation-session', { ctmSessionId: 'isolation-session', rowCount: 1 });
    worker = createDb.createDbOwnerWorkerClient({
      dbPath,
      workerPath,
      autoRecycle: false,
      requestTimeoutMs: 0,
      onCursorInvalidated: (ids) => invalidated.push(ids),
    });
    const mutation = createDb.commitDeltaPayload('isolation-session');
    assert.deepEqual(await worker.request('runDbMutation', mutation), { completed: true });
    // Causal barrier for the late-side-effect check: the isolation recycle must end THIS
    // thread. Its exit is listened for before the deadline request that triggers the recycle.
    const firstWorker = worker._worker;
    const firstWorkerExited = new Promise((resolve) => firstWorker.once('exit', resolve));
    await assert.rejects(worker.request('runDbMutation', mutation), { code: 'OP_DEADLINE' });
    await S.waitFor(() => worker.getStatus().isolationRecycleCount === 1
      && !worker.getStatus().recycling
      && worker.getStatus().ready, { label: 'the isolation recycle never produced a ready worker' });
    await firstWorkerExited;
    firstWorker.postMessage({ type: 'late' }); // dropped: the thread has exited
    assert.deepEqual(await worker.request('runDbMutation', mutation), { resumed: true });
    assert.equal(fs.readFileSync(completedMarker, 'utf8'), 'durable', 'a completed write survives recycle');
    assert.equal(fs.readFileSync(resumedMarker, 'utf8'), 'durable', 'the fresh worker accepts the next write');
    assert.equal(fs.existsSync(lateMarker), false, 'terminated worker cannot resume a late side effect');
    assert.equal(S.rowCursors.get('isolation-session'), null, 'uncertain row cursors are invalidated');
    assert.deepEqual(invalidated, [['isolation-session']]);
    assert.equal(worker.getStatus().autoRecycle, false);
    assert.equal(worker.getStatus().isolationRecycleCount, 1);
    assert.equal(worker.getStatus().ready, true);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    S.rowCursors.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('deadline quarantine survives mandatory worker isolation recycling', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-quarantine-recycle-'));
  const workerPath = path.join(dir, 'deadline-worker.js');
  const dbPath = path.join(dir, 'deadline.db');
  const attemptPath = `${dbPath}.attempts`;
  let worker = null;
  try {
    fs.writeFileSync(workerPath, `
      const fs = require('node:fs');
      const { parentPort, workerData } = require('node:worker_threads');
      parentPort.postMessage({ type: 'ready' });
      parentPort.on('message', (msg) => {
        if (msg.type === 'request') {
          fs.appendFileSync(workerData.dbPath + '.attempts', 'x');
          parentPort.postMessage({ type: 'response', requestId: msg.requestId, error: {
            message: 'deadline', code: 'OP_DEADLINE'
          }});
          parentPort.postMessage({ type: 'isolation-recycle', reason: 'test deadline' });
        } else if (msg.type === 'close') {
          parentPort.postMessage({ type: 'closed' });
          parentPort.close();
        }
      });
    `);
    worker = createDb.createDbOwnerWorkerClient({
      dbPath,
      workerPath,
      autoRecycle: false,
      requestTimeoutMs: 0,
      opQuarantineCooldownMs: 60_000,
    });
    const request = () => worker.request('runIncrementalConversationImport', { sessionId: 'source-a' });
    await assert.rejects(request(), { code: 'OP_DEADLINE' });
    await S.waitFor(() => {
      const status = worker.getStatus();
      return status.isolationRecycleCount >= 1 && !status.recycling && status.ready;
    }, { label: 'the first isolation recycle completes' });
    await assert.rejects(request(), { code: 'OP_DEADLINE' });
    await S.waitFor(() => {
      const status = worker.getStatus();
      return status.isolationRecycleCount >= 2 && !status.recycling;
    }, { label: 'the second isolation recycle completes' });
    await assert.rejects(request(), { code: 'CTM_DB_OWNER_OP_QUARANTINED' });
    assert.equal(fs.readFileSync(attemptPath, 'utf8'), 'xx', 'quarantined request never reaches a fresh worker');
    assert.equal(worker.getStatus().opQuarantine.quarantineCount, 1);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('DB owner worker catchUpTranscriptFiles ingests JSONL on the worker thread', async () => {
  // Regression for the worker-offload fix: transcript catch-up (the heavy JSONL tail
  // ingest that froze the main thread for seconds on a cold synced volume) now runs on the db-owner
  // worker. Drive the op directly and assert it ingests rows the main connection can read.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-catchup-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

    // A small Claude JSONL transcript on disk for the worker to ingest.
    const jsonlPath = path.join(dir, 'agent-catchup.jsonl');
    const line = (o) => `${JSON.stringify(o)}\n`;
    fs.writeFileSync(jsonlPath,
      line({ type: 'user', timestamp: '2026-06-04T10:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'a worker-offloaded prompt' }] } }) +
      line({ type: 'assistant', timestamp: '2026-06-04T10:00:01.000Z', parentUuid: 'p1', message: { role: 'assistant', content: [{ type: 'text', text: 'a worker-offloaded answer' }] } })
    );

    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    const result = await worker.request('catchUpTranscriptFiles', {
      sessionId: 'agent-catchup',
      filePaths: [jsonlPath],
      providerByAgentId: { 'agent-catchup': 'claude' },
      maxBytesPerFile: 1024 * 1024,
    }, { priority: 'low' });
    assert.ok(result && result.inserted >= 2, `worker ingested transcript rows, got ${JSON.stringify(result)}`);

    // The main connection sees the worker-committed rows (WAL).
    const { loadTranscriptMessages } = require('../../../lib/transcript-store');
    const msgs = loadTranscriptMessages(db.getDb(), ['agent-catchup']).map((m) => `${m.role}:${m.text}`);
    assert.deepEqual(msgs, ['user:a worker-offloaded prompt', 'assistant:a worker-offloaded answer']);
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('DB owner worker commits provider-owned conversation rows on the worker thread', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-convimport-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

    const mutations = [
      { op: 'upsert', sourceEventKey: 'event:1', semanticMessageKey: 'message:1', role: 'user', text: 'offloaded prompt', timestamp: '2026-06-05T10:00:00.000Z' },
      { op: 'upsert', sourceEventKey: 'event:2', semanticMessageKey: 'message:2', role: 'assistant', text: 'offloaded answer', timestamp: '2026-06-05T10:00:01.000Z' },
    ];
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    const result = await worker.request('runDbMutation', createDb.commitDeltaPayload('agent-conv-offload', mutations));
    assert.equal(result.contentChanges, 2);
    assert.deepEqual(db.readConversationItemsV2({
      sessionId: 'agent-conv-offload',
    }).map((row) => row.text), [
      'offloaded prompt',
      'offloaded answer',
    ]);
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('DB owner worker readSessionUserPrompts returns only human user rows, newest-first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-goal-prompts-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

    const mutations = [
      { op: 'upsert', sourceEventKey: 'event:1', semanticMessageKey: 'message:1', role: 'user', text: 'first human prompt', timestamp: '2026-06-05T10:00:00.000Z' },
      { op: 'upsert', sourceEventKey: 'event:2', semanticMessageKey: 'message:2', role: 'assistant', text: 'assistant reply', timestamp: '2026-06-05T10:00:01.000Z' },
      { op: 'upsert', sourceEventKey: 'event:3', semanticMessageKey: 'message:3', role: 'user', text: 'second human prompt', timestamp: '2026-06-05T10:00:02.000Z' },
    ];
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    const committed = await worker.request('runDbMutation', createDb.commitDeltaPayload('agent-conv-goal', mutations));
    assert.equal(committed.contentChanges, 3);
    const rows = await worker.request('readSessionUserPrompts', { sessionId: 'agent-conv-goal', limit: 3 });
    assert.deepEqual(rows.map((row) => row.text), ['second human prompt', 'first human prompt']);
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('DB owner worker prepares scrollback identity (no DB scrollback chunks post-v10)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-prepare-scrollback-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });

    const before = db.getOwnerWriteQueueStatus();
    const result = await worker.request('prepareScrollbackForSession', {
      sessionId: 'worker-prepare',
      identity: {
        agentType: 'codex',
        agentSessionId: 'agent-prepare',
        providerResumeId: 'agent-prepare',
        cwd: dir,
        cmd: 'codex',
        args: ['resume', 'agent-prepare'],
      },
      options: { requireIdentity: true },
    });

    // Identity guard still works (scrollback_identity table is retained). There are
    // no DB scrollback chunks to clear anymore, so cleared is false / rowCountBefore 0.
    assert.equal(result.reason, 'missing_identity');
    assert.equal(result.cleared, false);
    assert.equal(result.rowCountBefore, 0);
    assert.equal(db.getScrollbackIdentity('worker-prepare').agent_session_id, 'agent-prepare');
    assert.equal(db.getOwnerWriteQueueStatus().enqueued, before.enqueued);
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('DB owner worker owns startup task lifecycle writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-startup-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    db.addStartupTask('worker-startup', 'Worker startup', 'codex', [], dir);
    db.dbFor('startup_tasks')
      .prepare("UPDATE startup_tasks SET status = 'resuming' WHERE ctm_session_id = ?")
      .run('worker-startup');
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });

    const before = db.getOwnerWriteQueueStatus();
    assert.deepEqual(
      await worker.request('heartbeatStartupTasks', { sessionIds: ['worker-startup'] }),
      { heartbeat: 1 }
    );
    const afterHeartbeat = db.dbFor('startup_tasks')
      .prepare('SELECT status, ctm_pid FROM startup_tasks WHERE ctm_session_id = ?')
      .get('worker-startup');
    assert.equal(afterHeartbeat.status, 'resuming');
    assert.equal(typeof afterHeartbeat.ctm_pid, 'number');

    assert.deepEqual(
      await worker.request('retireStartupTask', { sessionId: 'worker-startup' }),
      { retired: true }
    );
    assert.equal(db.getStartupTask('worker-startup'), null);
    assert.equal(
      db.dbFor('startup_tasks').prepare('SELECT COUNT(*) AS count FROM startup_tasks WHERE ctm_session_id = ?').get('worker-startup').count,
      0
    );
    assert.equal(db.getOwnerWriteQueueStatus().enqueued, before.enqueued);
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('DB owner worker owns session rename persistence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-rename-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    db.createSessionWithStartupTask({
      sessionId: 'worker-rename',
      label: 'Before rename',
      cmd: 'codex',
      args: [],
      cwd: dir,
      sessionData: {
        provider: 'codex',
        cwd: dir,
        title: 'Before rename',
        projectEntry: 'worker-rename',
        projectPath: dir,
      },
    });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });

    const before = db.getOwnerWriteQueueStatus();
    assert.deepEqual(
      await worker.request('renameSession', {
        sessionId: 'worker-rename',
        liveSessionId: 'worker-rename',
        title: 'After rename',
      }, { priority: 'urgent', requestClass: 'user-blocking' }),
      { renamed: true }
    );

    // getSessionTitleNew now carries `titleSource` beside `userRenamed` — the rename door
    // writes the owner's own name at rank 50, so the source word is the literal 'user'.
    assert.deepEqual(db.getSessionTitleNew('worker-rename'), {
      title: 'After rename',
      userRenamed: true,
      titleSource: 'user',
    });
    assert.equal(db.getStartupTask('worker-rename').label, 'After rename');
    assert.equal(db.getOwnerWriteQueueStatus().enqueued, before.enqueued);
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});