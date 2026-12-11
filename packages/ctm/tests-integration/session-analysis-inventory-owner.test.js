'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getEventListeners } = require('node:events');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const {
  createSessionAnalysisWorkerCoordinator,
} = require('../lib/session-analysis-worker-coordinator');
const {
  persistSessionAnalysisInventory,
} = require('../lib/session-analysis-inventory');

test('inventory persistence rejects malformed, duplicate, and oversized session IDs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-inventory-validation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const currentSessionIds of [
    null,
    [null],
    [''],
    ['   '],
    [42],
    ['duplicate', 'duplicate'],
    ['x'.repeat(241)],
  ]) {
    await assert.rejects(
      persistSessionAnalysisInventory({ artifactDir: dir, currentSessionIds }),
      (error) => error?.code === 'CTM_ANALYSIS_INVENTORY_INVALID',
      `expected rejection for ${JSON.stringify(currentSessionIds)}`,
    );
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'invalid input never publishes an artifact');
});

test('inventory persistence retains an operation-plus-cleanup double fault', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-inventory-double-fault-'));
  const originalWriteFile = fs.promises.writeFile;
  const originalUnlink = fs.promises.unlink;
  t.after(() => {
    fs.promises.writeFile = originalWriteFile;
    fs.promises.unlink = originalUnlink;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.promises.writeFile = async () => {
    throw Object.assign(new Error('inventory write failed'), { code: 'EIO' });
  };
  fs.promises.unlink = async () => {
    throw Object.assign(new Error('unlink failed at /private/secret/inventory'), { code: 'EACCES' });
  };

  await assert.rejects(
    persistSessionAnalysisInventory({ artifactDir: dir, currentSessionIds: ['valid-id'] }),
    (error) => error?.code === 'EIO'
      && error?.cleanupError?.code === 'EACCES'
      && /private\/secret/.test(error.cleanupError.message),
  );
});

test('DB owner consumes opaque inventory, deletes stale analyses off-main, and removes artifact', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-inventory-owner-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousDevPort = process.env.DEV_CTM_PORT;
  const previousWedgeFlag = process.env.CTM_TEST_DB_OWNER_WEDGE;
  const previousUpsertPauseFlag = process.env.CTM_TEST_ANALYSIS_UPSERT_PAUSE;
  process.env.CTM_DATA_DIR = dir;
  process.env.DEV_CTM_PORT = '45997';
  process.env.CTM_TEST_DB_OWNER_WEDGE = '1';
  process.env.CTM_TEST_ANALYSIS_UPSERT_PAUSE = '1';
  delete require.cache[require.resolve('../db')];
  const db = require('../db');
  const dbPath = path.join(dir, 'task-manager.db');
  let worker;
  t.after(async () => {
    try { if (worker) await worker.close(); } catch { /* cleanup best effort */ }
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* cleanup best effort */ }
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousDevPort === undefined) delete process.env.DEV_CTM_PORT;
    else process.env.DEV_CTM_PORT = previousDevPort;
    if (previousWedgeFlag === undefined) delete process.env.CTM_TEST_DB_OWNER_WEDGE;
    else process.env.CTM_TEST_DB_OWNER_WEDGE = previousWedgeFlag;
    if (previousUpsertPauseFlag === undefined) delete process.env.CTM_TEST_ANALYSIS_UPSERT_PAUSE;
    else process.env.CTM_TEST_ANALYSIS_UPSERT_PAUSE = previousUpsertPauseFlag;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  db.initDb(dbPath);
  const telemetry = db.dbFor('session_analyses');

  db.upsertSessionAnalysis({ session_id: 'rollback-a', title: 'rollback alpha' });
  db.upsertSessionAnalysis({ session_id: 'rollback-b', title: 'rollback beta' });
  const beforeRollbackFts = telemetry.prepare('SELECT COUNT(*) AS count FROM session_analyses_fts').get().count;
  let cancellationChecks = 0;
  assert.throws(
    () => db.deleteStaleAnalyses([], { shouldCancel: () => ++cancellationChecks > 1 }),
    (error) => error?.code === 'CTM_DB_OWNER_REQUEST_CANCELLED',
  );
  assert.deepEqual(
    telemetry.prepare("SELECT ctm_session_id FROM session_analyses WHERE ctm_session_id LIKE 'rollback-%' ORDER BY ctm_session_id").all(),
    [{ ctm_session_id: 'rollback-a' }, { ctm_session_id: 'rollback-b' }],
    'a cancellation after the first delete rolls the complete stale-analysis transaction back',
  );
  assert.equal(
    telemetry.prepare('SELECT COUNT(*) AS count FROM session_analyses_fts').get().count,
    beforeRollbackFts,
    'FTS deletion rolls back with the analysis row',
  );
  db.deleteSessionAnalysis('rollback-a');
  db.deleteSessionAnalysis('rollback-b');

  telemetry.prepare('INSERT INTO session_analyses (ctm_session_id) VALUES (?)').run('keep-me');
  telemetry.prepare('INSERT INTO session_analyses (ctm_session_id) VALUES (?)').run('delete-me');
  const artifactDir = path.join(dir, 'analysis-inventory');
  const incompleteArtifact = await persistSessionAnalysisInventory({
    artifactDir,
    currentSessionIds: ['keep-me'],
    generation: 10,
  });
  assert.equal(incompleteArtifact.complete, true);
  const startedWaiters = [];
  worker = createDbOwnerWorkerClient({
    dbPath,
    onRequestStarted: (event) => {
      const index = startedWaiters.findIndex((waiter) => waiter.op === event.op);
      if (index >= 0) startedWaiters.splice(index, 1)[0].resolve();
    },
  });
  await assert.rejects(worker.request('deleteStaleSessionAnalysesFromArtifact', {
    artifactDir,
    artifact: { ...incompleteArtifact, complete: false },
  }, { priority: 'low', requestClass: 'batch' }),
  (error) => error?.code === 'CTM_ANALYSIS_INVENTORY_INCOMPLETE');
  assert.deepEqual(
    telemetry.prepare('SELECT ctm_session_id FROM session_analyses ORDER BY ctm_session_id').all(),
    [{ ctm_session_id: 'delete-me' }, { ctm_session_id: 'keep-me' }],
    'DB owner rejects incomplete inventory before deleting anything',
  );

  const malformedInventories = [
    { label: 'null ID', ids: [null] },
    { label: 'empty ID', ids: [''] },
    { label: 'duplicate ID', ids: ['keep-me', 'keep-me'] },
    { label: 'oversized ID', ids: ['x'.repeat(241)] },
    { label: 'descriptor count mismatch', ids: ['keep-me'], descriptorCount: 2 },
  ];
  for (const [index, malformed] of malformedInventories.entries()) {
    const malformedPath = path.join(
      artifactDir,
      `session-analysis-inventory-malformed-${index}.json`,
    );
    const body = `${JSON.stringify({
      schemaVersion: 1,
      generation: 20 + index,
      complete: true,
      currentSessionIds: malformed.ids,
    })}\n`;
    fs.writeFileSync(malformedPath, body);
    await assert.rejects(worker.request('deleteStaleSessionAnalysesFromArtifact', {
      artifactDir,
      artifact: {
        schemaVersion: 1,
        path: malformedPath,
        count: malformed.descriptorCount ?? malformed.ids.length,
        generation: 20 + index,
        byteLength: Buffer.byteLength(body),
        complete: true,
      },
    }, { priority: 'low', requestClass: 'batch' }),
    (error) => error?.code === 'CTM_ANALYSIS_INVENTORY_INVALID', malformed.label);
    assert.deepEqual(
      telemetry.prepare('SELECT ctm_session_id FROM session_analyses ORDER BY ctm_session_id').all(),
      [{ ctm_session_id: 'delete-me' }, { ctm_session_id: 'keep-me' }],
      `${malformed.label} is rejected before deleting anything`,
    );
  }

  const doubleFaultPath = path.join(artifactDir, 'session-analysis-inventory-directory.json');
  fs.mkdirSync(doubleFaultPath);
  await assert.rejects(worker.request('deleteStaleSessionAnalysesFromArtifact', {
    artifactDir,
    artifact: {
      schemaVersion: 1,
      path: doubleFaultPath,
      count: 0,
      generation: 30,
      byteLength: 1,
      complete: true,
    },
  }, { priority: 'low', requestClass: 'batch' }), (error) => {
    assert.equal(error?.code, 'CTM_ANALYSIS_INVENTORY_TOO_LARGE');
    assert.ok(error.cleanupError, 'secondary unlink failure crosses the worker boundary');
    assert.ok(['EISDIR', 'EPERM'].includes(error.cleanupError.code));
    assert.doesNotMatch(error.cleanupError.message, new RegExp(dir));
    return true;
  });

  const artifact = await persistSessionAnalysisInventory({
    artifactDir,
    currentSessionIds: ['keep-me'],
    generation: 11,
  });

  const result = await worker.request('deleteStaleSessionAnalysesFromArtifact', {
    artifactDir,
    artifact,
  }, { priority: 'low', requestClass: 'batch' });

  assert.deepEqual(result, { removed: 1, inventoryCount: 1, generation: 11 });
  assert.deepEqual(
    telemetry.prepare('SELECT ctm_session_id FROM session_analyses ORDER BY ctm_session_id').all(),
    [{ ctm_session_id: 'keep-me' }],
  );
  assert.equal(fs.existsSync(artifact.path), false);

  const waitForStart = (op) => new Promise((resolve) => startedWaiters.push({ op, resolve }));
  const analysisPayload = (sessionId) => ({
    action: 'upsertSessionAnalysis',
    args: [{
      session_id: sessionId,
      title: 'must not commit',
      session_modified_at: 'stale-generation',
    }],
  });

  const holdStarted = waitForStart('testHoldWriteLock');
  const hold = worker.request('testHoldWriteLock', { durationMs: 250 }, {
    priority: 'low', requestClass: 'bulk',
  });
  await holdStarted;
  const queuedCoordinator = createSessionAnalysisWorkerCoordinator({
    runWorker: async () => { throw new Error('selection is not used by this ownership test'); },
  });
  const queuedSignal = queuedCoordinator.signalForGeneration(0);
  const queuedUpsert = worker.request('runDbMutation', analysisPayload('queued-stale'), {
    signal: queuedSignal,
    priority: 'low',
    requestClass: 'background',
  });
  queuedCoordinator.recordAcceptedInput();
  await assert.rejects(queuedUpsert, (error) => error?.name === 'AbortError' && error?.code === 'ABORT_ERR');
  assert.equal(getEventListeners(queuedSignal, 'abort').length, 0,
    'queued cancellation removes the DB-owner client listener');
  await hold;
  assert.equal(
    telemetry.prepare('SELECT 1 FROM session_analyses WHERE ctm_session_id = ?').get('queued-stale'),
    undefined,
    'a generation abort removes the queued upsert before it can commit',
  );

  const runningStarted = waitForStart('runDbMutation');
  const runningCoordinator = createSessionAnalysisWorkerCoordinator({
    runWorker: async () => { throw new Error('selection is not used by this ownership test'); },
  });
  const runningSignal = runningCoordinator.signalForGeneration(0);
  const runningUpsert = worker.request('runDbMutation', {
    ...analysisPayload('running-stale'),
    testPauseBeforeAnalysisWriteMs: 250,
  }, {
    signal: runningSignal,
    priority: 'low',
    requestClass: 'background',
  });
  await runningStarted;
  runningCoordinator.recordAcceptedInput();
  await assert.rejects(runningUpsert, (error) => error?.name === 'AbortError' && error?.code === 'ABORT_ERR');
  assert.equal(getEventListeners(runningSignal, 'abort').length, 0,
    'running cancellation removes the DB-owner client listener');
  const successfulController = new AbortController();
  await worker.request('runDbMutation', analysisPayload('current-generation'), {
    signal: successfulController.signal,
    priority: 'low',
    requestClass: 'background',
  });
  assert.equal(getEventListeners(successfulController.signal, 'abort').length, 0,
    'a successful DB-owner response also removes its AbortSignal listener');
  assert.ok(
    telemetry.prepare('SELECT 1 FROM session_analyses WHERE ctm_session_id = ?').get('current-generation'),
  );
  // Absence proof after a causal barrier: the worker queue is strictly serial
  // (workers/db-owner-worker.js slow-op watchdog comment; the head lease is released only
  // when the op settles), so the 'current-generation' request above ran only AFTER the
  // aborted running-stale op finished its testPauseBeforeAnalysisWriteMs and either
  // committed or threw.
  assert.equal(
    telemetry.prepare('SELECT 1 FROM session_analyses WHERE ctm_session_id = ?').get('running-stale'),
    undefined,
    'a generation abort observed immediately before the atomic write prevents commit',
  );
});
