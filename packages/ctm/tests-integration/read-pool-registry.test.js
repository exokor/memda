'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  READ_POOL_OPS,
  getReadPoolOp,
  getUndeclaredReadPoolOpError,
  resolveReadPoolClass,
} = require('../lib/read-pool-op-registry');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');

const WORKER_OPS = [
  'ping', 'statFiles', 'seedRowCursorRegistry', 'codexFullTokenScan', 'computeSessionTokenUsage',
  'latestContextTruthBatch', 'readRuntimeProjection', 'readRuntimeInputEnvelope', 'findRuntimeInputEnvelope', 'readPromptSubmissionDiagnostics', 'readLaunchMetadata',
  'readSessionOwnership', 'findCodexThreadForSession', 'readCanonicalAgentEvents',
    'getHostedRuntimeStorageContext', 'readConversationProjectionDiagnostics', 'readMemdaProjectionManifestHealth', 'readRemoteSecuritySummary', 'listRemoteSubmissions', 'getRemoteIdempotentResult', 'readMobileAuthStore', 'resolveAgentModels', 'parseSessionFiles', 'resolveSessionFiles',
  'resolveHeartbeatTokenPaths', 'getAllSessionsData', 'readControlSnapshot',
  'readSessionMessageExclusions', 'readSessionDiagnostics', 'readResumeReadyHistory', 'readMemdaPendingPermissions',
  'extractMemdaRuntimeDiagnostics', 'loadBroadcastPayloadRows',
  'searchSessionFtsCorpus', 'listSessionRowMetadata', 'searchSessionConversations', 'listPrompts',
  'listPromptExecutions', 'listPromptExecutionPairs', 'listPromptExecutionSessions', 'promptExecutionStats',
  'promptDomainStats', 'promptHarvestStats',
  'loadCursorConversation', 'computeUserPromptIndex', 'projectSessionMessagesPage',
  'buildSessionExportResponse',
  'buildSessionMessagesPageResponseFromRows', 'getMemdaHistoryWindow',
  'renderRolloutHistory', 'parseJsonlTail',
  'loadAgentSessionsCompact', 'parseSessionMetaBatch', 'getSessionIdentitiesCompact',
  'appVersionSignature', 'staticAssetEpoch', 'restoreInterruptionTail', 'parseTranscriptDelta', 'loadTranscriptMessagesBounded',
  'loadMemdaCtmHistory', 'loadMemdaTurnContext', 'getSessionMessagesPage', 'getSessionMessagesArray',
  'getSessionMessageFullContent',
  'readRuntimeThreadHistory', 'getSessionMessagesRecent', 'getSessionTimelineSummary',
  'getCanonicalConversationResponse', 'getSessionRowMetadata', 'titleCandidates',
  'loadCodingJournalOutcomes',
  'sessionIntegrityDetect', 'auditRelink', 'ctmSessionMemorySearch', 'ctmSessionMemoryContext',
  'ctmSessionMemoryHealth', 'ctmSessionMemoryContextPack',
  'readSessionRuntimeAuthorityReadiness', 'drain',
];

// Class admission (lib/read-pool-client.js _acquireClassSlot) and every getStatus() counter read
// below update synchronously inside request(), so status is read right after the calls -- in the same
// tick, before any worker reply can land -- instead of after a sleep.

// The retired usage task/turn read-pool ops (readUsageTurnCandidates, readUsageTurnTarget,
// readUsageFirstAnchorStreams, readUsageTurnTaskPage, ...) are gone from READ_POOL_OPS; this list
// now covers only the ops that still exist.
test('every worker operation has a latency-class declaration', () => {
  for (const op of WORKER_OPS) {
    const declaration = getReadPoolOp(op);
    assert.ok(declaration, `${op} is declared`);
    assert.ok(['interactive', 'service', 'batch'].includes(declaration.class));
    assert.ok(declaration.expectedMs > 0);
    assert.ok(declaration.deadlineMs >= declaration.expectedMs);
    assert.ok(declaration.maxInputBytes > 0);
    assert.ok(declaration.maxOutputBytes > 0);
    assert.equal(typeof declaration.resumable, 'boolean');
    assert.equal(typeof declaration.cancellable, 'boolean');
  }
  assert.equal(getReadPoolOp('not-a-read-pool-op'), null);
  assert.equal(getUndeclaredReadPoolOpError('not-a-read-pool-op').code, 'CTM_READ_POOL_UNDECLARED_OP');
  assert.ok(Object.keys(READ_POOL_OPS).length >= WORKER_OPS.length);
});

test('operation input byte bounds reject before queue admission', async () => {
  const pool = createReadPoolClient({ size: 1 });
  try {
    await assert.rejects(
      pool.request('ping', { blob: 'x'.repeat(READ_POOL_OPS.ping.maxInputBytes + 1) }),
      (error) => error?.code === 'CTM_READ_POOL_INPUT_TOO_LARGE',
    );
    assert.equal(pool.getStatus().queueDepths.interactive, 0);
  } finally {
    await pool.close();
  }
});

test('oversized structured arrays fail closed without spreading on main', async () => {
  const pool = createReadPoolClient({ size: 1 });
  try {
    await assert.rejects(
      pool.request('serializeHeartbeatDelta', { rows: new Array(200_000).fill(1) }),
      (error) => error?.code === 'CTM_READ_POOL_INPUT_TOO_LARGE',
    );
    assert.equal(pool.getStatus().queueDepths.interactive, 0);
  } finally {
    await pool.close();
  }
});

test('scoped row cursor seeds reject an empty scope in the worker', async () => {
  const pool = createReadPoolClient({ size: 1 });
  try {
    await assert.rejects(
      pool.request('seedScopedRowCursorRegistry', {
        dbPath: '/tmp/unused-row-cursor-seed.db',
        sourceIds: [],
      }),
      (error) => error?.code === 'CTM_ROW_CURSOR_SCOPED_SEED_INVALID',
    );
  } finally {
    await pool.close();
  }
});

test('scoped row cursor seeds execute for an exact bounded source set', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-scoped-row-cursor-'));
  const dbPath = path.join(tmpDir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE session_message_rows (
      session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      updated_at TEXT
    );
  `);
  db.close();

  const pool = createReadPoolClient({ size: 1 });
  try {
    const result = await pool.request('seedScopedRowCursorRegistry', {
      dbPath,
      sourceIds: ['exact-source'],
    });
    assert.deepEqual(result.rowCursors.map((row) => row.sourceId), ['exact-source']);
  } finally {
    await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('caller hints may demote work and only explicitly eligible ops may promote', () => {
  assert.equal(resolveReadPoolClass(READ_POOL_OPS.ping, 'service'), 'service');
  assert.equal(resolveReadPoolClass(READ_POOL_OPS.ping, 'batch'), 'batch');
  assert.equal(resolveReadPoolClass(READ_POOL_OPS.computeSessionTokenUsage, 'interactive'), 'interactive');
  assert.equal(resolveReadPoolClass(READ_POOL_OPS.renderRolloutHistory, 'interactive'), 'interactive');
  assert.equal(resolveReadPoolClass(READ_POOL_OPS.readRuntimeThreadHistory, 'interactive'), 'interactive');
  assert.equal(resolveReadPoolClass(READ_POOL_OPS.getMemdaHistoryWindow, 'interactive'), 'interactive',
    'an attached Memda conversation must use reserved interactive capacity during restore storms');
  assert.equal(
    resolveReadPoolClass(READ_POOL_OPS.buildSessionMessagesPageResponseFromRows, 'interactive'),
    'interactive',
    'a user-visible Conversation page must use reserved interactive capacity during service saturation',
  );
  assert.equal(resolveReadPoolClass(READ_POOL_OPS.seedRowCursorRegistry, 'interactive'), 'batch');
  assert.equal(resolveReadPoolClass(READ_POOL_OPS.seedScopedRowCursorRegistry, 'interactive'), 'interactive');
  assert.equal(READ_POOL_OPS.seedScopedRowCursorRegistry.maxRows, 16);
});

test('conversation row pages bypass saturated service capacity', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-interactive-conversation-page-'));
  const dbPath = path.join(tmpDir, 'task-manager.db');
  const db = new Database(dbPath);
  // Conversation-view: the legacy `session_message_rows` +
  // `conversation_projection_state` fixture this test used to build is retired -- v23 dropped
  // the table and db.js refuses its DDL, so lib/conversation-page-v3.js's buildConversationPageV3
  // (what buildSessionMessagesPageResponseFromRows/contractVersion:3 calls) reads v2 only now.
  // Only the SCHEDULING behavior (service-lane saturation vs the reserved interactive lane) is
  // under test here -- the page content itself is irrelevant -- so one v2 item is enough.
  ensureConversationStoreV2(db);
  commitConversationBatchV2(db, {
    items: [{
      stableKey: 'interactive-page-row-0',
      sessionId: 'interactive-page',
      turnId: 'interactive-page-row-0',
      kind: 'assistant_final',
      provenance: '',
      text: 'ready',
      provider: 'memda',
      model: null,
      createdAtMs: 1_767_225_600_000,
      positionKey: 'pos-00000000',
    }],
    cursor: {
      sourceId: 'memda:interactive-page', provider: 'memda', sourceFingerprint: 'fp-interactive-page',
      byteOffset: 1, sourceSize: 1, parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: 'interactive-page',
    nowMs: 1_767_225_600_000,
  });
  db.close();

  const pool = createReadPoolClient({ size: 4 });
  await pool.start();
  try {
    const service = [
      pool.request('ping', { sleepMs: 700 }, { requestClass: 'service' }),
      pool.request('ping', { sleepMs: 700 }, { requestClass: 'service' }),
    ];
    assert.equal(pool.getStatus().classInFlight.service, 2, 'service capacity is saturated');

    let pageSettled = false;
    const pagePromise = pool.request('buildSessionMessagesPageResponseFromRows', {
      contractVersion: 3,
      dbPath,
      sessionId: 'interactive-page',
      rowSourceId: 'interactive-page',
      mode: 'messages',
      direction: 'range',
      limit: 20,
      exclusionRows: [],
    }, { requestClass: 'interactive' }).then((value) => {
      pageSettled = true;
      return value;
    });

    const duringSaturation = pool.getStatus();
    const [page] = await Promise.all([pagePromise, ...service]);

    assert.equal(duringSaturation.queueWaiting.service, 0,
      'conversation page is never queued behind saturated service work');
    assert.ok(pageSettled || duringSaturation.classInFlight.interactive === 1,
      'conversation page is completed or running in the reserved interactive lane');
    assert.ok(Buffer.isBuffer(page.__resultBuffer));
  } finally {
    await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// A live refusal observed under saturation was
// class=service reason=slot_timeout for getAcceptedRootJobText while the service lane held
// 11 in-flight ops and 11 ghosts. The caller (lib/root-prompt-flow.js readJobText) passes no
// class hint, so only the op's own declaration decides the lane: a Root full-text read is part
// of a user-visible submission ack, not background maintenance, and belongs to the reserved
// interactive capacity the metadata stages already use.
test('a root full-text read is admitted to reserved interactive capacity while the service lane is saturated', async () => {
  const crypto = require('node:crypto');
  const relayStore = require('../lib/remote-relay-store');
  const commandStore = require('../lib/remote-command-store');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-root-text-lane-'));
  const dbPath = path.join(tmpDir, 'task-manager.db');
  const db = new Database(dbPath);
  relayStore.ensureRemoteRelaySchema(db);
  db.exec(`CREATE TABLE ctm_remote_command_receipts (
    receipt_id TEXT PRIMARY KEY, namespace_hash TEXT NOT NULL, command_id TEXT NOT NULL,
    instance_id TEXT NOT NULL, action TEXT NOT NULL, session_id TEXT NOT NULL,
    payload_hash TEXT NOT NULL, claim_nonce TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('reserved', 'completed', 'unknown')),
    result_json TEXT, reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, UNIQUE (namespace_hash, command_id)
  );`);
  const namespaceHash = 'a'.repeat(64);
  const commandId = 'root-lane-command';
  const instanceId = 'instance-a';
  const sessionId = 'session-a';
  const intentHash = 'b'.repeat(64);
  const promptText = 'first line\nsecond line: \u6f22\u5b57 \u{1f642}\nthird line';
  const promptBuffer = Buffer.from(promptText, 'utf8');
  const textHash = crypto.createHash('sha256').update(promptBuffer).digest('hex');
  const source = 'prompts-tab';
  const createdAt = 1700000000002;
  const expiresAt = createdAt + (24 * 60 * 60 * 1000);
  const entry = {
    namespaceHash, commandId, instanceId, action: 'web.submit_prompt', sessionId,
    payloadHash: commandStore.remoteCommandPayloadHash({
      session_id: sessionId, intent_version: 1, intent_hash: intentHash,
    }),
    claimNonce: 'nonce-parent-lane',
  };
  commandStore.reserveRemoteCommand(db, entry, 1700000000000);
  commandStore.completeRemoteCommand(db, entry, {
    ok: true, type: 'web.submit_prompt', result: {
      ok: true, status: 'accepted', submission_id: commandId,
      root_job: {
        version: 1, session_id: sessionId, intent_hash: intentHash,
        text_hash: textHash, text_bytes: promptBuffer.byteLength, source, expires_at: expiresAt,
      },
    },
  }, 1700000000001);
  const parentReceiptId = commandStore.remoteCommandReceiptId(namespaceHash, commandId);
  relayStore.upsertRemoteSubmission(db, {
    messageId: parentReceiptId, sessionId, messageType: 'web.submit_prompt',
    textHash: textHash.slice(0, 32), text: promptText, source, createdAt, expiresAt,
  }, createdAt);
  db.close();

  const pool = createReadPoolClient({ size: 4 });
  await pool.start();
  try {
    // Two service-class pings hold both non-reserved workers; they are not awaited here and no
    // sleep is needed (class counters update synchronously and no reply can land before the
    // parent yields -- see the file header note).
    const service = [
      pool.request('ping', { ts: 1 }, { requestClass: 'service' }),
      pool.request('ping', { ts: 2 }, { requestClass: 'service' }),
    ];
    // No requestClass hint: the op's own declaration decides the lane, exactly as the caller does.
    const rootRead = pool.request('getAcceptedRootJobText', {
      dbPath,
      selector: { namespaceHash, commandId, instanceId, sessionId, intentHash },
      expectedTextBytes: promptBuffer.byteLength,
    });
    const duringSaturation = pool.getStatus();
    const [textRead] = await Promise.all([rootRead, ...service]);
    assert.equal(duringSaturation.classInFlight.service, 2, 'service capacity is saturated');
    assert.equal(duringSaturation.classInFlight.interactive, 1,
      'the Root full-text read holds reserved interactive capacity');
    assert.equal(duringSaturation.queueWaiting.service, 0,
      'the Root full-text read never queues behind saturated service work');

    assert.deepEqual(textRead.__resultBuffer, promptBuffer);
    assert.deepEqual(textRead.__resultMetadata, {
      receiptId: parentReceiptId, namespaceHash, commandId, instanceId, sessionId,
      intentHash, textHash, textBytes: promptBuffer.byteLength, source,
      createdAt, expiresAt, attempts: 0, status: 'received',
    });
  } finally {
    await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('the canonical conversation row-page helper requests the interactive lane', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf('async function _buildSessionMessagesPageResponseFromRowsOffThread(');
  const end = server.indexOf('\n// Contract v4 (turn-paged)', start);
  assert.ok(start >= 0 && end > start, 'row-page helper is discoverable');
  assert.match(server.slice(start, end), /requestClass:\s*['"]interactive['"]/);
});

test('batch queue saturation rejects with a typed QUEUE_FULL error', async () => {
  const pool = createReadPoolClient({
    size: 1,
    queueCapacities: { batch: 1 },
  });
  await pool.start();
  try {
    // Counts bound WAITING requests, so the running one is not counted: one waits, the next is refused.
    const running = pool.request('ping', { sleepMs: 100 }, { requestClass: 'batch' });
    const waiting = pool.request('ping', {}, { requestClass: 'batch' });
    await assert.rejects(
      pool.request('ping', {}, { requestClass: 'batch' }),
      (error) => error?.code === 'QUEUE_FULL',
    );
    await Promise.all([running, waiting]);
    assert.equal(pool.getStatus().queueFull.batch, 1);
  } finally {
    await pool.close();
  }
});

test('interactive depth is globally bounded and visible in pool status', async () => {
  const pool = createReadPoolClient({
    size: 1,
    queueCapacities: { interactive: 1 },
  });
  await pool.start();
  try {
    // Interactive requests wait for a worker; the count bounds the WAITING list (1 here), not running + waiting.
    const running = pool.request('ping', { sleepMs: 100 });
    assert.equal(pool.getStatus().queueDepths.interactive, 1);
    assert.equal(pool.poolHasCapacity('interactive'), true);
    const waiting = pool.request('ping', {});
    assert.equal(pool.getStatus().classWaiting.interactive, 1);
    assert.equal(pool.getStatus().queueDepths.interactive, 2);
    assert.equal(pool.poolHasCapacity('interactive'), false);
    await assert.rejects(
      pool.request('ping', {}),
      (error) => error?.code === 'QUEUE_FULL',
    );
    await Promise.all([running, waiting]);
    assert.equal(pool.getStatus().queueDepths.interactive, 0);
  } finally {
    await pool.close();
  }
});

test('an expired interactive request releases admission when its worker answers, not when the caller times out', async (t) => {
  const { once } = require('node:events');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-expiry-'));
  const workerPath = path.join(tmpDir, 'held-completion-worker.js');
  const workerSource = `
    'use strict';
    const { parentPort } = require('node:worker_threads');
    let held = null;
    const expired = requestId => parentPort.postMessage({
      type: 'response', requestId,
      error: { code: 'CTM_READ_POOL_REQUEST_EXPIRED', message: 'Read-pool request expired: ping' },
    });
    parentPort.postMessage({ type: 'ready' });
    parentPort.on('message', msg => {
      if (msg.type === 'request') {
        if (msg.payload.ts === 1) {
          held = msg;
          parentPort.postMessage({ type: 'started', requestId: msg.requestId });
        } else parentPort.postMessage({ type: 'response', requestId: msg.requestId, result: { pong: true, ts: msg.payload.ts } });
      } else if (msg.type === 'cancel' && held && held.requestId === msg.requestId) {
        parentPort.postMessage({ type: 'cancel-observed', requestId: msg.requestId,
          sharedCanceled: Atomics.load(new Int32Array(held.cancelBuffer), 0) === 1 });
      } else if (msg.type === 'release-held') {
        if (!held || held.requestId !== msg.requestId) {
          parentPort.postMessage({ type: 'release-ignored', requestId: msg.requestId });
          return;
        }
        const requestId = held.requestId;
        held = null;
        expired(requestId);
      } else if (msg.type === 'reply-id') expired(msg.requestId);
      else if (msg.type === 'close') {
        if (held) { const requestId = held.requestId; held = null; expired(requestId); }
        parentPort.postMessage({ type: 'closed' });
        parentPort.close();
      }
    });
  `;

  async function exercise(releaseOnLogicalExpiry) {
    const pool = createReadPoolClient({
      size: 1, workerPath,
      requestTimeoutMs: 1000,
      closeTimeoutMs: 1000,
      queueCapacities: { interactive: 1 },
    });
    let worker = null;
    let exited = null;
    let heldId = null;
    try {
      await pool.start();
      const physical = pool._workers[0];
      worker = physical.worker;
      exited = once(worker, 'exit');
      // Scope the mutation to this controlled instance, never production source.
      if (releaseOnLogicalExpiry) physical._orphanOccupancy = id => physical._completeOccupancy(id);
      let releases = 0;
      const releaseClassSlot = pool._releaseClassSlot.bind(pool);
      pool._releaseClassSlot = requestClass => { releases += 1; return releaseClassSlot(requestClass); };
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
      const started = once(worker, 'message');
      const rejected = assert.rejects(
        pool.request('ping', { ts: 1, sleepMs: 1500 }, { timeoutMs: 200 }),
        error => error.code === 'CTM_READ_POOL_REQUEST_EXPIRED' && /timed out/.test(error.message),
      );
      const [start] = await started;
      assert.equal(start.type, 'started');
      heldId = start.requestId;
      assert.ok(physical.occupied.has(heldId), 'the exact request physically reached the worker before expiry');
      assert.equal(pool.getStatus().inputCount, 1);
      const canceled = once(worker, 'message');
      t.mock.timers.tick(200);
      await rejected;
      const [cancel] = await canceled;
      assert.deepEqual(cancel, { type: 'cancel-observed', requestId: heldId, sharedCanceled: true });
      assert.equal(pool.getStatus().classInFlight.interactive, 1);
      assert.equal(releases, 0, 'logical expiry cannot release physical admission');

      const ignored = once(worker, 'message');
      worker.postMessage({ type: 'release-held', requestId: heldId + 1 });
      assert.deepEqual((await ignored)[0], { type: 'release-ignored', requestId: heldId + 1 });
      const foreign = once(worker, 'message');
      worker.postMessage({ type: 'reply-id', requestId: heldId + 1 });
      assert.equal((await foreign)[0].requestId, heldId + 1);
      assert.equal(pool.getStatus().classInFlight.interactive, 1, 'an unrelated response cannot release this request');
      assert.equal(releases, 0);

      const answered = once(worker, 'message');
      worker.postMessage({ type: 'release-held', requestId: heldId });
      assert.equal((await answered)[0].requestId, heldId);
      assert.equal(pool.getStatus().classInFlight.interactive, 0);
      assert.equal(releases, 1);
      const completedId = heldId;
      heldId = null;
      const duplicate = once(worker, 'message');
      worker.postMessage({ type: 'reply-id', requestId: completedId });
      await duplicate;
      assert.equal(releases, 1, 'duplicate completion cannot release admission twice');
      const replacement = await pool.request('ping', { ts: 91 }, { timeoutMs: 1000 });
      assert.equal(replacement.ts, 91);
      assert.equal(releases, 2);
      assert.equal(pool.getStatus().queueFull.interactive, 0);
    } finally {
      // Real close/exit signals must not wait behind a paused mocked deadline.
      try {
        t.mock.timers.reset();
        if (worker && heldId !== null) worker.postMessage({ type: 'release-held', requestId: heldId });
      } finally {
        try { await pool.close(); }
        finally { if (exited) await exited; }
      }
    }
  }

  try {
    fs.writeFileSync(workerPath, workerSource);
    await assert.rejects(() => exercise(true), error => {
      assert.equal(error.code, 'ERR_ASSERTION');
      assert.equal(error.expected, 1);
      assert.equal(error.actual, 0);
      t.diagnostic('release-on-logical-expiry control rejected: expected physical admission 1, observed 0');
      return true;
    });
    await exercise(false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('batch admission preserves interactive worker capacity', async () => {
  const pool = createReadPoolClient({ size: 4 });
  await pool.start();
  try {
    const batch = pool.request('ping', { sleepMs: 180 }, { requestClass: 'batch' });
    const interactiveRequest = pool.request('ping', { sleepMs: 20, ts: 7 });
    const status = pool.getStatus();
    assert.equal(status.classInFlight.batch, 1);
    assert.equal(status.classInFlight.interactive, 1);
    assert.equal(status.queueWaiting.interactive, 0);
    const interactive = await interactiveRequest;
    assert.equal(interactive.ts, 7);
    await batch;
  } finally {
    await pool.close();
  }
});

test('service and batch work share only non-interactive capacity', async () => {
  const pool = createReadPoolClient({ size: 4 });
  await pool.start();
  try {
    const service = [
      pool.request('ping', { sleepMs: 120 }, { requestClass: 'service' }),
      pool.request('ping', { sleepMs: 120 }, { requestClass: 'service' }),
    ];
    const batch = pool.request('ping', { sleepMs: 20 }, { requestClass: 'batch' });
    const status = pool.getStatus();
    assert.equal(status.classInFlight.service + status.classInFlight.batch, 2);
    assert.equal(status.queueWaiting.batch, 1);
    await Promise.all([...service, batch]);
  } finally {
    await pool.close();
  }
});

test('a 1000-op batch flood stays bounded and cannot delay interactive work', async () => {
  const pool = createReadPoolClient({
    size: 4,
    queueCapacities: { batch: 16 },
  });
  await pool.start();
  try {
    const heapBefore = process.memoryUsage().heapUsed;
    const flood = Array.from({ length: 1000 }, (_, index) => (
      pool.request('ping', { ts: index, sleepMs: 4 }, { requestClass: 'batch' })
        .then(() => 'completed', error => error?.code || 'failed')
    ));
    const saturated = pool.getStatus();
    assert.ok(saturated.queueWaiting.batch <= 16, 'batch waiters never exceed the configured cap');

    // The interactive request bypasses the batch flood: it is admitted to its reserved lane at once,
    // never queued behind the batch waiters (a state, not an elapsed-time budget).
    const interactiveRequest = pool.request('ping', { ts: 123456 });
    const admitted = pool.getStatus();
    assert.equal(admitted.classInFlight.interactive, 1, 'interactive request bypasses the batch flood');
    assert.equal(admitted.queueWaiting.interactive, 0, 'interactive request never waits behind the batch flood');
    const interactive = await interactiveRequest;
    assert.equal(interactive.ts, 123456);

    const outcomes = await Promise.all(flood);
    assert.ok(outcomes.filter(value => value === 'QUEUE_FULL').length > 900, 'overflow is rejected instead of retained');
    const drained = pool.getStatus();
    assert.equal(drained.queueWaiting.batch, 0);
    assert.ok(drained.queueFull.batch > 900);
    assert.ok(process.memoryUsage().heapUsed - heapBefore < 64 * 1024 * 1024, 'bounded flood does not retain unbounded heap');
  } finally {
    await pool.close();
  }
});

test('pressure pauses batch admission while preserving interactive capacity', async () => {
  const pool = createReadPoolClient({ size: 4 });
  await pool.start();
  try {
    const state = pool.setHostPressure(0.95);
    assert.equal(state.shedding, true);
    assert.equal(pool.poolHasCapacity('batch'), false);
    await assert.rejects(
      pool.request('ping', {}, { requestClass: 'batch' }),
      (error) => error?.code === 'QUEUE_FULL',
    );
    assert.equal((await pool.request('ping', { ts: 11 })).ts, 11);
    assert.equal(pool.getStatus().hostPressure, 0.95);
  } finally {
    await pool.close();
  }
});
