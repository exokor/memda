'use strict';
const S = require('../state');
const createDb = require('../parts/01-create-db');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



S.test('DB owner worker saves uploaded images without using the primary owner queue', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-image-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });

    const before = db.getOwnerWriteQueueStatus();
    const imageBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
      0x89,
    ]);
    const result = await worker.request('saveImage', {
      promptId: 0,
      buffer: imageBytes,
      filename: 'worker-upload.png',
      mimeType: 'image/png',
    }, { priority: 'urgent' });

    assert.ok(result.id > 0);
    assert.match(result.filename, /\.png$/);
    assert.equal(fs.existsSync(result.path), true);
    assert.equal(db.getOwnerWriteQueueStatus().enqueued, before.enqueued);
    assert.deepEqual(
      db.dbFor('images').prepare('SELECT filename, mime_type, file_path FROM images WHERE id = ?').get(result.id),
      { filename: 'worker-upload.png', mime_type: 'image/png', file_path: result.path }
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

S.test('DB owner worker runs prompt harvest off the primary owner queue', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-harvest-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const restoreSessionEnv = createDb.withIsolatedSessionEnv(dir);
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });

    const before = db.getOwnerWriteQueueStatus();
    const result = await worker.request('runIncrementalLifecycleRefresh', {});

    assert.ok(result && typeof result === 'object');
    assert.equal(db.getOwnerWriteQueueStatus().enqueued, before.enqueued);
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    restoreSessionEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('DB owner worker addApprovalObservationsBatch inserts a coalesced batch in one op', async () => {
  // The approval-observation write path (~20k/day) was one worker op per event; it now coalesces
  // into ONE batch op per flush window. Drive the real op and assert the main connection reads the
  // worker-committed categorical rows in order, without retaining reconstructive screen payloads.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-approval-batch-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let worker = null;
  try {
    db = createDb.freshDb(dir);
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });

    const res = await worker.request('addApprovalObservationsBatch', {
      entries: [
        { sessionId: 'WB', providerId: 'claude', policyDecision: 'detected', gated: true, gateReason: 'bash', redactedScreenTail: 'one' },
        { sessionId: 'WB', providerId: 'codex', policyDecision: 'none', gated: false, redactedScreenTail: 'x'.repeat(8000) },
      ],
    });
    assert.equal(res.inserted, 2, 'worker reports the batch count');

    const rows = db.listApprovalObservations({ sessionId: 'WB', limit: 50 }); // id DESC → newest first
    assert.equal(rows.length, 2, 'both rows committed and visible to the main connection');
    assert.equal(rows[1].provider_id, 'claude');
    assert.equal(rows[1].gated, 1);
    assert.equal(rows[0].provider_id, 'codex');
    assert.equal(Object.hasOwn(rows[1], 'redacted_screen_tail'), false, 'worker does not persist gated screen text');
    assert.equal(Object.hasOwn(rows[0], 'redacted_screen_tail'), false, 'worker does not persist routine screen text');
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown is best-effort; the temp DB is discarded */ }
    delete S.__require.cache[S.__require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Regression: the constructor REQUIRES a dbPath and throws when it is missing/empty.
// This is the contract that server.js's _getCtmDbWorkerClient relies on — it must check
// dbModule.getDbPath() and return null (so _runCtmDbWorkerOp rejects) rather than construct
// the client with a falsy dbPath. getDbPath() is transiently null during a DB close/reset/
// checkpoint window; before the guard, a background timer (_pruneApprovalObservationsBackground,
// WAL checkpoint) that hit that window constructed the client with no dbPath → this throw became
// an UNCAUGHT exception that crashed the whole primary process (observed: a FATAL that restarted
// the live server). Locking the throw here pins the failure mode the guard exists to neutralize.
S.test('CtmDbOwnerWorkerClient requires a dbPath (guards the null-getDbPath crash window)', () => {
  assert.throws(() => createDb.createDbOwnerWorkerClient({}), /requires dbPath/);
  assert.throws(() => createDb.createDbOwnerWorkerClient({ dbPath: '' }), /requires dbPath/);
  assert.throws(() => createDb.createDbOwnerWorkerClient({ dbPath: null }), /requires dbPath/);
  assert.throws(() => createDb.createDbOwnerWorkerClient({ dbPath: undefined }), /requires dbPath/);
});

for (const exitCode of [23, 0]) {
  S.test(`worker exit ${exitCode} after a possible commit invalidates affected cursor state`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-commit-exit-'));
    const workerPath = path.join(dir, 'commit-exit-worker.js');
    const previousDataDir = process.env.CTM_DATA_DIR;
    let worker;
    try {
      fs.writeFileSync(workerPath, `
        const { parentPort } = require('node:worker_threads');
        parentPort.postMessage({ type: 'ready' });
        parentPort.on('message', (msg) => {
          if (msg && msg.type === 'request') setImmediate(() => process.exit(${exitCode}));
        });
      `);
      S.rowCursors.clear();
      S.rowCursors.publish('commit-exit-session', { ctmSessionId: 'commit-exit-session', rowCount: 1 });
      let invalidated = null;
      worker = createDb.createDbOwnerWorkerClient({
        dbPath: path.join(dir, 'task-manager.db'),
        workerPath,
        requestTimeoutMs: 0,
        onCursorInvalidated: (sourceIds) => { invalidated = sourceIds; },
      });
      await assert.rejects(
        () => worker.request('runDbMutation', createDb.commitDeltaPayload('commit-exit-session')),
        new RegExp(`exited with code ${exitCode}`),
      );
      assert.equal(S.rowCursors.get('commit-exit-session'), null,
        'a commit without a response cannot leave a trusted pre-commit cursor');
      assert.deepEqual(invalidated, ['commit-exit-session']);
    } finally {
      try { if (worker) await worker.close(); } catch {}
      S.rowCursors.clear();
      if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = previousDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// Turns a worker death from a mystery into a one-line diagnosis: assert the op that was in
// flight (and its identifying args, not full payload) is actually named in the logged
// attribution line, not just that "something" got logged.
S.test('a worker death logs which op was in flight (attribution, not a mystery)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-death-attribution-'));
  const workerPath = path.join(dir, 'death-attribution-worker.js');
  const previousDataDir = process.env.CTM_DATA_DIR;
  let worker;
  try {
    fs.writeFileSync(workerPath, `
      const { parentPort } = require('node:worker_threads');
      parentPort.postMessage({ type: 'ready' });
      parentPort.on('message', (msg) => {
        if (msg && msg.type === 'request') setImmediate(() => process.exit(1));
      });
    `);
    const errorLines = [];
    worker = createDb.createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'task-manager.db'),
      workerPath,
      requestTimeoutMs: 0,
      logger: { error: (...args) => errorLines.push(args.join(' ')), log: () => {}, warn: () => {} },
    });
    await assert.rejects(
      () => worker.request('runDbMutation', createDb.commitDeltaPayload('death-attribution-session')),
      /exited with code 1/,
    );
    // Death attribution is now rolled up (60s window) so a crash-loop cannot repeat this line
    // once per death. Force the window closed to observe the (still one-line)
    // diagnosis without waiting out the real window.
    worker._workerDeathRollup.flush();
    const attributionLine = errorLines.find((line) => line.includes('[ctm-db-worker]') && line.includes('died'));
    assert.ok(attributionLine, `expected a death-attribution log line, got: ${JSON.stringify(errorLines)}`);
    assert.match(attributionLine, /exit code 1/);
    assert.match(attributionLine, /op=runDbMutation/);
    assert.match(attributionLine, /action=commitConversationBatchV2/);
    assert.match(attributionLine, /sessionId=death-attribution-session/);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    S.rowCursors.clear();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('cursor-write error response invalidates state after a possible partial commit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-partial-error-'));
  const workerPath = path.join(dir, 'partial-error-worker.js');
  let worker;
  try {
    fs.writeFileSync(workerPath, `
      const { parentPort } = require('node:worker_threads');
      parentPort.postMessage({ type: 'ready' });
      parentPort.on('message', (msg) => {
        if (msg && msg.type === 'request') {
          parentPort.postMessage({
            type: 'response',
            requestId: msg.requestId,
            error: { message: 'failed after partial commit', code: 'PARTIAL_COMMIT' },
          });
        } else if (msg && msg.type === 'close') {
          parentPort.postMessage({ type: 'closed' });
          parentPort.close();
        }
      });
    `);
    S.rowCursors.clear();
    S.rowCursors.publish('partial-error-session', {
      ctmSessionId: 'partial-error-session', rowCount: 2, maxMessageIndex: 1,
    });
    let invalidated = null;
    worker = createDb.createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'task-manager.db'),
      workerPath,
      requestTimeoutMs: 0,
      onCursorInvalidated: (sourceIds) => { invalidated = sourceIds; },
    });

    await assert.rejects(
      () => worker.request('runDbMutation', createDb.commitDeltaPayload('partial-error-session')),
      /failed after partial commit/,
    );
    assert.equal(S.rowCursors.get('partial-error-session'), null);
    assert.deepEqual(invalidated, ['partial-error-session']);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    S.rowCursors.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('cursor-write timeout invalidates immediately and a late partial-commit error invalidates again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-timeout-late-error-'));
  const workerPath = path.join(dir, 'timeout-late-error-worker.js');
  let worker;
  try {
    fs.writeFileSync(workerPath, `
      const { parentPort } = require('node:worker_threads');
      parentPort.postMessage({ type: 'ready' });
      parentPort.on('message', (msg) => {
        // Answer only after the client's own timeout posted its cancel: the response is
        // late by construction, never by a timer race against the request deadline.
        if (msg && msg.type === 'cancel') {
          parentPort.postMessage({
            type: 'response',
            requestId: msg.requestId,
            error: { message: 'late failure after partial commit', code: 'PARTIAL_COMMIT' },
          });
        } else if (msg && msg.type === 'close') {
          parentPort.postMessage({ type: 'closed' });
          parentPort.close();
        }
      });
    `);
    S.rowCursors.clear();
    S.rowCursors.publish('timeout-late-error-session', {
      ctmSessionId: 'timeout-late-error-session', rowCount: 2, maxMessageIndex: 1,
    });
    const invalidations = [];
    let resolveLateInvalidation;
    const lateInvalidation = new Promise((resolve) => { resolveLateInvalidation = resolve; });
    worker = createDb.createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'task-manager.db'),
      workerPath,
      requestTimeoutMs: 20, /* timing-keep: the deadline under test; the fake answers only after cancel */
      onCursorInvalidated: (sourceIds) => {
        invalidations.push(sourceIds);
        if (invalidations.length === 2) resolveLateInvalidation();
      },
    });

    await assert.rejects(
      () => worker.request('runDbMutation', createDb.commitDeltaPayload('timeout-late-error-session')),
      /timed out/,
    );
    assert.equal(S.rowCursors.get('timeout-late-error-session'), null,
      'timeout immediately drops the cursor that may predate a partial commit');
    assert.deepEqual(invalidations, [['timeout-late-error-session']],
      'timeout schedules the first targeted reseed');

    // Simulate the timeout-triggered reseed completing before the late worker error.
    // The error still represents an uncertain partial commit and must invalidate the
    // newly seeded value before its request uncertainty is cleared.
    S.rowCursors.publish('timeout-late-error-session', {
      ctmSessionId: 'timeout-late-error-session', rowCount: 3, maxMessageIndex: 2,
    });
    await lateInvalidation;

    assert.equal(S.rowCursors.get('timeout-late-error-session'), null);
    assert.deepEqual(invalidations, [
      ['timeout-late-error-session'],
      ['timeout-late-error-session'],
    ]);
    assert.equal(worker._uncertainCursorWrites.size, 0,
      'late response cleanup clears uncertainty only after invalidation');
  } finally {
    try { if (worker) await worker.close(); } catch {}
    S.rowCursors.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('cursor-write timeout invalidates again after a late successful response', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-timeout-late-success-'));
  const workerPath = path.join(dir, 'timeout-late-success-worker.js');
  let worker;
  try {
    fs.writeFileSync(workerPath, `
      const { parentPort } = require('node:worker_threads');
      parentPort.postMessage({ type: 'ready' });
      parentPort.on('message', (msg) => {
        // Answer only after the client's own timeout posted its cancel (one-sided race).
        if (msg && msg.type === 'cancel') {
          parentPort.postMessage({
            type: 'response',
            requestId: msg.requestId,
            result: { ok: true },
            rowCursors: [{
              sourceId: 'timeout-late-success-session',
              ctmSessionId: 'timeout-late-success-session',
              rowCount: 4,
              maxMessageIndex: 3,
              dense: true,
            }],
          });
        } else if (msg && msg.type === 'close') {
          parentPort.postMessage({ type: 'closed' });
          parentPort.close();
        }
      });
    `);
    S.rowCursors.clear();
    S.rowCursors.publish('timeout-late-success-session', {
      ctmSessionId: 'timeout-late-success-session', rowCount: 2, maxMessageIndex: 1,
    });
    const invalidations = [];
    worker = createDb.createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'task-manager.db'),
      workerPath,
      requestTimeoutMs: 20, /* timing-keep: the deadline under test; the fake answers only after cancel */
      onCursorInvalidated: (sourceIds) => { invalidations.push(sourceIds); },
    });

    await assert.rejects(
      () => worker.request('runDbMutation', createDb.commitDeltaPayload('timeout-late-success-session')),
      /timed out/,
    );
    assert.equal(S.rowCursors.get('timeout-late-success-session'), null);
    assert.deepEqual(invalidations, [['timeout-late-success-session']]);

    S.rowCursors.publish('timeout-late-success-session', {
      ctmSessionId: 'timeout-late-success-session', rowCount: 3, maxMessageIndex: 2,
    });
    await S.waitFor(() => worker._uncertainCursorWrites.size === 0, {
      label: 'the late success response was never consumed',
    });

    assert.equal(worker._uncertainCursorWrites.size, 0, 'late success response was consumed');
    assert.equal(S.rowCursors.get('timeout-late-success-session'), null,
      'response cursor is invalidated after ingest so reseed owns the final state');
    assert.deepEqual(invalidations, [
      ['timeout-late-success-session'],
      ['timeout-late-success-session'],
    ]);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    S.rowCursors.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('cursor-writing requests carry the main registry baseline into the worker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-cursor-base-'));
  const workerPath = path.join(dir, 'cursor-base-worker.js');
  let worker;
  try {
    fs.writeFileSync(workerPath, `
      const { parentPort } = require('node:worker_threads');
      parentPort.postMessage({ type: 'ready' });
      parentPort.on('message', (msg) => {
        if (msg && msg.type === 'request') {
          parentPort.postMessage({
            type: 'response',
            requestId: msg.requestId,
            result: { rowCursorBases: msg.rowCursorBases || [] },
          });
        } else if (msg && msg.type === 'close') {
          parentPort.postMessage({ type: 'closed' });
          parentPort.close();
        }
      });
    `);
    S.rowCursors.clear();
    S.rowCursors.publish('cursor-base-session', {
      ctmSessionId: 'cursor-base-session',
      rowCount: 120,
      maxMessageIndex: 119,
      dense: true,
    });
    worker = createDb.createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'task-manager.db'),
      workerPath,
      requestTimeoutMs: 0,
    });

    const result = await worker.request('runDbMutation', createDb.commitDeltaPayload('cursor-base-session'));
    assert.equal(result.rowCursorBases.length, 1);
    assert.equal(result.rowCursorBases[0].sourceId, 'cursor-base-session');
    assert.equal(result.rowCursorBases[0].rowCount, 120);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    S.rowCursors.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('agent-scoped cursor writes carry the canonical owner baseline into the worker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-owner-base-'));
  const workerPath = path.join(dir, 'cursor-base-worker.js');
  let worker;
  try {
    fs.writeFileSync(workerPath, `
      const { parentPort } = require('node:worker_threads');
      parentPort.postMessage({ type: 'ready' });
      parentPort.on('message', (msg) => {
        if (msg && msg.type === 'request') {
          parentPort.postMessage({
            type: 'response',
            requestId: msg.requestId,
            result: { rowCursorBases: msg.rowCursorBases || [] },
          });
        } else if (msg && msg.type === 'close') {
          parentPort.postMessage({ type: 'closed' });
          parentPort.close();
        }
      });
    `);
    S.rowCursors.clear();
    S.rowCursors.publish('owner-session', {
      ctmSessionId: 'owner-session',
      rowCount: 120,
      maxMessageIndex: 119,
      dense: true,
    });
    S.rowCursors.publish('agent-session', {
      ctmSessionId: 'owner-session',
      jsonlSize: 4096,
      cursorOffset: 4096,
    });
    worker = createDb.createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'task-manager.db'),
      workerPath,
      requestTimeoutMs: 0,
    });

    const result = await worker.request('applyTranscriptDelta', {
      agentSessionId: 'agent-session',
    });
    assert.deepEqual(
      result.rowCursorBases.map((entry) => entry.sourceId),
      ['owner-session', 'agent-session'],
    );
    assert.equal(result.rowCursorBases[0].rowCount, 120);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    S.rowCursors.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A fixed
// 5s breaker cooldown against a multi-minute wedge re-probes (and re-fails, re-logs)
// every 5s for the whole incident. These tests
// drive the breaker with an injected clock (node:test's mock.timers) rather than sleeping.
S.test('adaptive breaker cooldown bounds probe count for a 600s simulated wedge', () => {
  S.mock.timers.enable({ apis: ['Date'] });
  try {
    const client = createDb.createDbOwnerWorkerClient({
      dbPath: '/dev/null/not-a-real-db',
      degradeAfterTimeouts: 1,
    });
    client.logger = { warn() {}, log() {}, error() {} };
    const WEDGE_MS = 600_000;
    const start = Date.now();
    let probes = 0;
    while (Date.now() - start < WEDGE_MS) {
      // Each iteration simulates one half-open probe (or an urgent/non-best-effort request
      // that bypasses the breaker) reaching the worker and timing out again.
      client._recordTimeout('simulatedWedgedOp');
      probes += 1;
      const waitMs = Math.max(1, client._degradedUntil - Date.now());
      S.mock.timers.tick(waitMs);
    }
    assert.ok(probes <= 12, `expected <=12 probes over a 600s wedge, got ${probes}`);
    // Sanity anchor: the old fixed-5s cooldown produces ~120 over the same window
    // (600_000 / 5_000). The adaptive cooldown must land well under that.
    assert.ok(probes < 120, `expected far fewer than the fixed-cooldown baseline (~120), got ${probes}`);
  } finally {
    S.mock.timers.reset();
  }
});

S.test('cooldown resets to base after one real success', () => {
  S.mock.timers.enable({ apis: ['Date'] });
  try {
    const client = createDb.createDbOwnerWorkerClient({
      dbPath: '/dev/null/not-a-real-db',
      degradeAfterTimeouts: 1,
    });
    client.logger = { warn() {}, log() {}, error() {} };

    client._recordTimeout('op'); // episode 1
    assert.equal(client._degradedUntil - Date.now(), 5000, 'first degrade uses the base cooldown');
    S.mock.timers.tick(5000);

    client._recordTimeout('op'); // episode 2 — cooldown doubles
    assert.equal(client._degradedUntil - Date.now(), 10000, 'second consecutive re-degrade doubles the cooldown');
    S.mock.timers.tick(10000);

    client._recordTimeout('op'); // episode 3 — doubles again
    assert.equal(client._degradedUntil - Date.now(), 20000, 'cooldown keeps doubling across consecutive re-degrades');

    // One real success (any successful request) resets the breaker entirely.
    client._recordSuccess();
    assert.equal(client.isDegraded(), false, 'success clears the degraded window');
    assert.equal(client._consecutiveDegradeEpisodes, 0, 'success resets the episode counter');

    client._recordTimeout('op'); // back to episode 1
    assert.equal(client._degradedUntil - Date.now(), 5000, 'cooldown is back at base after the reset');
  } finally {
    S.mock.timers.reset();
  }
});

S.test('cooldown is capped at the ceiling and never exceeds it', () => {
  S.mock.timers.enable({ apis: ['Date'] });
  try {
    const client = createDb.createDbOwnerWorkerClient({
      dbPath: '/dev/null/not-a-real-db',
      degradeAfterTimeouts: 1,
    });
    client.logger = { warn() {}, log() {}, error() {} };
    for (let i = 0; i < 10; i++) {
      client._recordTimeout('op');
      const cooldown = client._degradedUntil - Date.now();
      // Exact under the mocked Date: base 5 s doubling per consecutive re-degrade, capped at 120 s.
      assert.equal(cooldown, Math.min(5_000 * 2 ** i, 120_000), `cooldown ${cooldown}ms must follow the capped doubling schedule`);
      S.mock.timers.tick(cooldown);
    }
    // After 10 consecutive re-degrades it must have reached the ceiling.
    client._recordTimeout('op');
    assert.equal(client._degradedUntil - Date.now(), 120_000);
  } finally {
    S.mock.timers.reset();
  }
});

// close() on a
// clean worker resolves { ok: true, closed: 'clean', durationMs } -- never
// bare `ok: true` without a `closed` discriminant.
S.test('close() on an idle worker resolves ok:true closed:clean with a durationMs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-close-clean-'));
  const db = createDb.freshDb(dir);
  let worker = null;
  try {
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    await worker.start();
    const result = await worker.close();
    assert.deepEqual(Object.keys(result).sort(), ['closed', 'durationMs', 'ok']);
    assert.equal(result.ok, true);
    assert.equal(result.closed, 'clean');
    assert.equal(typeof result.durationMs, 'number');
    worker = null;
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: teardown is best-effort; the assertions above already ran */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A close() that overruns its budget because the
// worker is genuinely stuck inside an op (testSyncBusyWait held by a test-owned
// SharedArrayBuffer gate), so the close race is one-sided: the worker cannot even read the close
// message until this test releases the gate) must: log exactly one
// `[ctm-db-worker] close timed out after` line naming active/ageMs/pending/
// queue; resolve `{ ok: false, closed: 'timed_out', ... }` (never reject);
// reject the in-flight request with a CTM_DB_OWNER_CLOSED error carrying
// `closed: 'timed_out'`; and let the parent wedge watchdog's poll fire at
// least once while the close is outstanding.
S.test('close() timing out on a held write logs one line, resolves timed_out, and still polls the parent watchdog', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-close-timeout-'));
  const db = createDb.freshDb(dir);
  let worker = null;
  const previousDevPort = process.env.DEV_CTM_PORT;
  const previousSyncWedgeFlag = process.env.CTM_TEST_DB_OWNER_SYNC_WEDGE;
  const previousPollMs = process.env.CTM_DB_OWNER_PARENT_WATCHDOG_POLL_MS;
  process.env.DEV_CTM_PORT = '1';
  process.env.CTM_TEST_DB_OWNER_SYNC_WEDGE = '1';
  const gate = new Int32Array(new SharedArrayBuffer(4));
  // The watchdog poll interval is configurable via this existing env
  // var — set low so at least one tick lands inside the 500ms close window.
  process.env.CTM_DB_OWNER_PARENT_WATCHDOG_POLL_MS = '50';
  const originalError = console.error;
  const errorLines = [];
  console.error = (...args) => errorLines.push(args.join(' '));
  const hogTicks = [];
  try {
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({
      dbPath: db.getDbPath(),
      requestTimeoutMs: 0,
      // Fire on the very first hog tick so the assertion doesn't depend on
      // timing beyond "at least one poll happened during the close window".
      parentWatchdogHogMs: 10,
      onParentWatchdogHog: (info) => hogTicks.push(info),
    });
    await worker.start();
    // durationMs is only the worker's safety cap; the gate ends the op.
    const held = worker.request('testSyncBusyWait', { durationMs: 170_000, gate }, { priority: 'low' });
    held.catch(() => {});
    // Let the op actually start (become the heartbeat's head op) before closing.
    await S.waitFor(() => worker._heartbeat.read().opId === S.opIdForName('testSyncBusyWait'), {
      label: 'testSyncBusyWait never reached the heartbeat',
    });
    await S.waitFor(() => worker.getStatus().workerActive, { label: 'the worker never reported its head op' });
    assert.ok(worker.getStatus().workerActive, 'testSyncBusyWait must be the observed head op before close()');

    const closeResult = await worker.close({ timeoutMs: 500 }); /* timing-keep: the close budget under test; the gate holds the write lock */
    await assert.rejects(held, (err) => err.code === 'CTM_DB_OWNER_CLOSED' && err.closed === 'timed_out');

    assert.equal(closeResult.ok, false);
    assert.equal(closeResult.closed, 'timed_out');
    assert.equal(closeResult.timeoutMs, 500);
    assert.equal(typeof closeResult.durationMs, 'number');
    assert.equal(closeResult.pending, 1, 'the still-in-flight testSyncBusyWait request');
    assert.ok(closeResult.queueDepths === null || typeof closeResult.queueDepths === 'object');
    // The evidence must NAME the in-flight op, not just prove a token exists.
    assert.equal(closeResult.active?.op, 'testSyncBusyWait');

    const closeLines = errorLines.filter((line) => line.startsWith('[ctm-db-worker] close timed out after'));
    assert.equal(closeLines.length, 1, 'exactly one close-timeout line, never more');
    assert.match(closeLines[0], /close timed out after 500ms/);
    assert.match(closeLines[0], /active=testSyncBusyWait /);
    assert.match(closeLines[0], /ageMs=\d+/);
    assert.equal(closeLines[0].includes(`pending=${closeResult.pending}`), true);
    assert.match(closeLines[0], /queue=u\S+\/h\S+\/l\S+/);

    // The parent wedge watchdog kept polling during the close, even
    // though the worker's own event loop was synchronously blocked on the gate.
    assert.ok(hogTicks.length >= 1, 'parent watchdog poll fired at least once during the close window');

    worker = null;
  } finally {
    // Never leave the worker blocked on the gate (up to its 170 s cap) on any path.
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    console.error = originalError;
    if (previousDevPort === undefined) delete process.env.DEV_CTM_PORT; else process.env.DEV_CTM_PORT = previousDevPort;
    if (previousSyncWedgeFlag === undefined) delete process.env.CTM_TEST_DB_OWNER_SYNC_WEDGE;
    else process.env.CTM_TEST_DB_OWNER_SYNC_WEDGE = previousSyncWedgeFlag;
    if (previousPollMs === undefined) delete process.env.CTM_DB_OWNER_PARENT_WATCHDOG_POLL_MS;
    else process.env.CTM_DB_OWNER_PARENT_WATCHDOG_POLL_MS = previousPollMs;
    try { if (worker) await worker.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A postMessage throw on close() (e.g. worker already gone) logs
// its own single line and resolves `{ ok: false, closed: 'post_failed', ... }`.
S.test('close() reports post_failed and logs one line when postMessage throws', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-close-postfail-'));
  const db = createDb.freshDb(dir);
  let worker = null;
  const originalError = console.error;
  const errorLines = [];
  console.error = (...args) => errorLines.push(args.join(' '));
  try {
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    await worker.start();
    const postMessageError = new Error('worker channel is gone');
    worker._worker.postMessage = () => { throw postMessageError; };
    const result = await worker.close();
    assert.equal(result.ok, false);
    assert.equal(result.closed, 'post_failed');
    assert.equal(result.error, postMessageError.message);
    assert.equal(typeof result.durationMs, 'number');
    const postFailLines = errorLines.filter((line) => line.startsWith('[ctm-db-worker] close postMessage failed:'));
    assert.equal(postFailLines.length, 1);
    assert.equal(postFailLines[0], `[ctm-db-worker] close postMessage failed: ${postMessageError.message}`);
    worker = null;
  } finally {
    console.error = originalError;
    try { if (worker) await worker.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A timed-out close()
// must NEVER terminate() the worker thread -- it leaves it running, still holding its
// better-sqlite3 handle, so the held write finishes and closes the DB the normal way instead
// of being torn down mid-transaction. Proven end to end: the thread survives the close()
// timeout, later posts its own `closed` message once the hold ends, and the database file it
// wrote to passes an integrity check from a fresh connection afterward.
S.test('close() timing out leaves the worker thread alive; it later closes cleanly and the DB stays intact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-close-survives-'));
  const db = createDb.freshDb(dir);
  let worker = null;
  const previousDevPort = process.env.DEV_CTM_PORT;
  const previousWedgeFlag = process.env.CTM_TEST_DB_OWNER_WEDGE;
  process.env.DEV_CTM_PORT = '1';
  process.env.CTM_TEST_DB_OWNER_WEDGE = '1';
  // Test-held gate: the write lock is held until this test releases it, so
  // the close budget below can only lose. 30 s is the op's own cap, not a race window.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const releaseGate = () => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); };
  try {
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    const dbPath = db.getDbPath();
    worker = createDb.createDbOwnerWorkerClient({ dbPath, requestTimeoutMs: 0 });
    await worker.start();
    const rawWorker = worker._worker;
    assert.ok(rawWorker, 'a real worker thread must exist before close()');
    // Listen for exit before anything can trigger it: the worker exits right after posting
    // `closed`, which can land while the awaits below are pending, and a listener attached
    // after the event never fires (an exit-hang under host load).
    const workerExited = new Promise((resolve) => rawWorker.once('exit', resolve));

    // The head op itself may resolve normally (it completed before close() ledgered the
    // outcome) or get swept into the post-close _rejectAllPending() -- outcome not asserted
    // here, but a handler must be attached immediately so the rejection is never briefly
    // unhandled (the test runner treats a late-attached .catch() as a failure).
    const held = worker.request('testHoldWriteLock', { durationMs: 30_000, gate }, { priority: 'low' })
      .catch(() => {});
    await S.waitFor(() => worker.getStatus().workerActive, { label: 'testHoldWriteLock never became the head op' });
    assert.ok(worker.getStatus().workerActive, 'testHoldWriteLock must be the observed head op before close()');

    const closedMessagePromise = new Promise((resolve) => {
      rawWorker.once('message', function onMessage(msg) {
        if (msg?.type !== 'closed') { rawWorker.once('message', onMessage); return; }
        resolve(msg);
      });
    });

    // One-sided (the close budget is the subject): the gate holds the write lock
    // until after this timeout has been observed, so 500 ms can only time out.
    const closeResult = await worker.close({ timeoutMs: 500 }); /* timing-keep: the close budget is the subject; the gate holds the write lock until release */
    assert.equal(closeResult.closed, 'timed_out');

    // The worker thread is still alive right after the client gives up waiting --
    // threadId stays a real (non-negative) id only while the thread is running.
    assert.ok(rawWorker.threadId >= 0, 'the worker thread must still be alive immediately after a timed-out close()');
    const Database = require('better-sqlite3');
    {
      // While the gate still holds the write lock, an independent reader sees an intact DB.
      const duringHold = new Database(dbPath, { readonly: true });
      try {
        assert.equal(duringHold.pragma('quick_check', { simple: true }), 'ok');
      } finally {
        duringHold.close();
      }
    }

    // Release the held write only now; once it commits the worker's own `{type:'close'}`
    // handler drains and posts `closed` on its own, unprompted by the client (whose close()
    // promise already settled).
    releaseGate();
    const closedMessage = await closedMessagePromise;
    assert.equal(closedMessage.closeError, null);
    assert.deepEqual(closedMessage.cancelled, { urgent: 0, high: 0, low: 0 });

    await held;

    await workerExited;
    worker = null;

    // The DB the worker just closed passes an integrity check from an independent connection.
    const verify = new Database(dbPath, { readonly: true });
    try {
      const result = verify.pragma('quick_check', { simple: true });
      assert.equal(result, 'ok');
    } finally {
      verify.close();
    }
  } finally {
    // Never leave the worker holding the write lock (up to its 30 s cap) on a failure path.
    releaseGate();
    if (previousDevPort === undefined) delete process.env.DEV_CTM_PORT; else process.env.DEV_CTM_PORT = previousDevPort;
    if (previousWedgeFlag === undefined) delete process.env.CTM_TEST_DB_OWNER_WEDGE; else process.env.CTM_TEST_DB_OWNER_WEDGE = previousWedgeFlag;
    try { if (worker) await worker.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// (a) a request posted directly to the worker after close was requested is
// answered inline with CTM_DB_OWNER_CLOSING well under 50ms -- the client's own request()
// already short-circuits once close() sets `_closed`, so this drives the worker's message
// handler directly to prove the guard exists independent of that client-side shortcut; (b)
// every task still queued when close() runs gets its own cancelled response (not a silent
// queue.clear()), and the worker's `closed.cancelled` count for that lane sums to N.
S.test('close() rejects a late raw request with CTM_DB_OWNER_CLOSING and drains queued low-lane tasks one by one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-close-drain-'));
  const db = createDb.freshDb(dir);
  let worker = null;
  const previousDevPort = process.env.DEV_CTM_PORT;
  const previousWedgeFlag = process.env.CTM_TEST_DB_OWNER_WEDGE;
  process.env.DEV_CTM_PORT = '1';
  process.env.CTM_TEST_DB_OWNER_WEDGE = '1';
  // Test-held gate: the active op holds the write lock until this test has
  // observed the late request's rejection. 30 s is the op's own cap, not a race window.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const releaseGate = () => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); };
  try {
    S.tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    worker = createDb.createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 0 });
    await worker.start();
    const rawWorker = worker._worker;

    // Keep the active lane busy so `closing` (set the instant the close message arrives)
    // governs the request/drain assertions deterministically instead of racing _close() itself.
    const held = worker.request('testHoldWriteLock', { durationMs: 30_000, gate }, { priority: 'low' });
    await S.waitFor(() => worker.getStatus().workerActive, { label: 'testHoldWriteLock never became the head op' });

    const N = 3;
    const queued = [];
    for (let i = 0; i < N; i += 1) {
      queued.push(worker.request('testHoldWriteLock', { durationMs: 1 }, { priority: 'low' })
        .then(() => ({ ok: true }), (err) => ({ ok: false, code: err.code })));
    }
    // Let the three low-lane requests actually reach the worker's queue before close(): the
    // out-of-band status reply is ordered after them, so it reports them queued.
    await S.waitFor(() => {
      worker.pingStatus();
      return worker.getStatus().pendingLow >= N;
    }, { label: 'the queued low-lane requests never reached the worker queue' });

    const closePromise = worker.close();

    // Assert the MECHANISM (answered inline by the message handler), not a
    // wall-clock budget. The three queued low-lane requests above can only settle once the
    // test releases the held write's gate and _close() drains the queue -- so a late request that
    // resolves BEFORE any of them proves it was intercepted synchronously in the 'request'
    // handler rather than enqueued behind the active op like the others were.
    const settleOrder = [];
    for (const [index, p] of queued.entries()) p.then(() => settleOrder.push(`queued-${index}`));
    const lateRequestId = 999999;
    const latePromise = new Promise((resolve) => {
      rawWorker.on('message', function onMessage(msg) {
        if (msg?.type !== 'response' || msg.requestId !== lateRequestId) return;
        rawWorker.off('message', onMessage);
        settleOrder.push('late');
        resolve(msg);
      });
    });
    rawWorker.postMessage({
      type: 'request', requestId: lateRequestId, op: 'testHoldWriteLock',
      payload: { durationMs: 1 }, priority: 'low', expiresAt: 0, deadline: 0,
    });
    const lateResponse = await latePromise;
    assert.equal(lateResponse.error?.code, 'CTM_DB_OWNER_CLOSING');
    assert.deepEqual(settleOrder, ['late'], 'no queued task may settle while the gate holds the write lock');

    // Only now let the held write commit so _close() can drain the queue.
    releaseGate();
    const queuedResults = await Promise.all(queued);
    assert.equal(settleOrder[0], 'late', `the late request must settle before any queued task (order was ${settleOrder.join(',')})`);
    let cancelledCount = 0;
    for (const result of queuedResults) {
      assert.equal(result.ok, false);
      assert.equal(result.code, 'CTM_DB_OWNER_REQUEST_CANCELLED');
      cancelledCount += 1;
    }
    assert.equal(cancelledCount, N);

    const closeResult = await closePromise;
    assert.equal(closeResult.closed, 'clean');
    await held.catch(() => {});
    worker = null;
  } finally {
    // Never leave the worker holding the write lock (up to its 30 s cap) on a failure path.
    releaseGate();
    if (previousDevPort === undefined) delete process.env.DEV_CTM_PORT; else process.env.DEV_CTM_PORT = previousDevPort;
    if (previousWedgeFlag === undefined) delete process.env.CTM_TEST_DB_OWNER_WEDGE; else process.env.CTM_TEST_DB_OWNER_WEDGE = previousWedgeFlag;
    try { if (worker) await worker.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});