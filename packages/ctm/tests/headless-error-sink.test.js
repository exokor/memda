'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');
const { waitFor } = require('../../../tools/wait-for');

// Polls the router's own status snapshot rather than racing the 'status' event against a raw
// watchdog timer — router.getStatus() reflects the same state the event carries.
function waitForRouterStatus(router, predicate, timeoutMs = 1000) {
  return waitFor(() => {
    const status = router.getStatus();
    return predicate(status) ? status : false;
  }, { timeoutMs, intervalMs: 10, label: 'headless router status condition' });
}

test('headless service reports transport failures by stable message type and exposes its sink snapshot', async () => {
  const { bindHeadlessTerminalService } = require('../lib/headless-term-service');
  const seen = [];
  const service = bindHeadlessTerminalService({
    postMessage(message) {
      seen.push(message.type);
      throw Object.assign(new Error(`send failed for ${message.type}`), { code: 'EPIPE' });
    },
  });

  await service.handleMessage({ type: 'create', sessionId: 'sink-session', cols: 80, rows: 24 });
  // A frame is minted only from a per-viewer delivery -- attach one before asking for
  // a keyframe, or there is nothing to emit (and nothing to fail transporting).
  await service.handleMessage({ type: 'client-attached', sessionId: 'sink-session', clientId: 'viewer', socketGeneration: 1 });
  // Attach alone no longer implies visibility -- an explicit view declaration is
  // required for any extraction.
  await service.handleMessage({
    type: 'set-viewing', sessionId: 'sink-session', viewers: [{ clientId: 'viewer', socketGeneration: 1 }],
  });
  await service.handleMessage({ type: 'keyframe-req', sessionId: 'sink-session', clientId: 'viewer', socketGeneration: 1 });
  await service.handleMessage({ type: 'getText', sessionId: 'missing-session', requestId: 'r1' });

  const stats = service.getStats();
  assert.ok(stats.errors);
  assert.ok(stats.errors.total >= 2);
  assert.ok(stats.errors.top.some((entry) => entry.scope === 'transport:frame'));
  assert.ok(stats.errors.top.some((entry) => entry.scope === 'transport:worker-error'));
  assert.ok(seen.includes('worker-error'));
  service.close();
});

test('headless frame failures deduplicate independently of session ids', async () => {
  const { bindHeadlessTerminalService } = require('../lib/headless-term-service');
  const service = bindHeadlessTerminalService({
    postMessage(message) {
      if (message.type === 'frame') throw Object.assign(new Error('frame pipe closed'), { code: 'EPIPE' });
    },
  });

  for (const sessionId of ['one', 'two']) {
    await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    // A frame is minted only from a per-viewer delivery -- attach one, then force a
    // keyframe (the fresh session's grid is blank, and attach alone will not emit into a blank
    // grid; a named keyframe-req bypasses that hold and forces the send attempt regardless).
    await service.handleMessage({ type: 'client-attached', sessionId, clientId: 'viewer', socketGeneration: 1 });
    // An explicit view declaration -- attach alone no longer implies visibility. This
    // itself also attempts one (failing) frame send, same scope/sample as the keyframe-req
    // below, so the x2-per-session dedup count this test proves still holds.
    await service.handleMessage({
      type: 'set-viewing', sessionId, viewers: [{ clientId: 'viewer', socketGeneration: 1 }],
    });
    await service.handleMessage({ type: 'keyframe-req', sessionId, clientId: 'viewer', socketGeneration: 1 });
  }

  const frameErrors = service.getStats().errors.top.filter((entry) =>
    entry.scope === 'transport:frame' && entry.sample === 'frame pipe closed'
  );
  assert.equal(frameErrors.length, 1, 'one dedup bucket regardless of session id');
  // Gaining a viewer (set-viewing) forces its OWN immediate keyframe attempt, so each of
  // the 2 sessions now makes 2 failing frame sends (gain + the explicit keyframe-req) -- 4
  // total, still deduplicated into the one bucket above.
  assert.equal(frameErrors[0].count, 4);
  service.close();
});

test('production headless worker wrapper returns its error-sink status snapshot', async (t) => {
  const worker = new Worker(path.join(__dirname, '..', 'workers', 'headless-term-worker.js'));
  // A fire-and-forget terminate() let the next test/suite
  // teardown proceed while this worker thread's message handler could still be mid-flight
  // -- if it tried to postMessage back to an already-terminating parent port, that
  // surfaced as an EPIPE on the worker side. Awaiting terminate() here guarantees the
  // thread is fully torn down before this hook returns.
  t.after(async () => { await worker.terminate(); });
  let received = null;
  let workerError = null;
  worker.on('message', (message) => {
    if (message?.type !== 'headless-status' || message.requestId !== 'status-1') return;
    received = message;
  });
  worker.on('error', (err) => { workerError = err; });

  worker.postMessage({ type: 'get-status', requestId: 'status-1' });
  const message = await waitFor(() => {
    if (workerError) throw workerError;
    return received;
  }, { intervalMs: 20, label: 'headless status response' });

  assert.equal(message.stats.terminals, 0);
  assert.deepEqual(message.stats.errors, {
    total: 0,
    unique: 0,
    dropped: 0,
    top: [],
    expectedTotal: 0,
    expected: [],
  });
});

test('headless router retains legacy worker status for parent health snapshots', async () => {
  const { createHeadlessTerminalRouter } = require('../lib/session-host-manager');
  const legacyWorker = new EventEmitter();
  let legacyStats = {
    terminals: 2,
    errors: { total: 3, unique: 1, top: [{ scope: 'transport:frame', count: 3 }] },
  };
  legacyWorker.postMessage = (message) => {
    setImmediate(() => {
      legacyWorker.emit('message', {
        type: 'headless-status',
        requestId: message.requestId,
        stats: legacyStats,
      });
    });
  };
  legacyWorker.terminate = () => Promise.resolve(0);
  const sessionHostManager = new EventEmitter();
  sessionHostManager.postHeadlessMessage = () => false;
  sessionHostManager.terminateAll = () => {};
  const router = createHeadlessTerminalRouter({ legacyWorker, sessionHostManager });

  const status = await router.refreshStatus();

  assert.equal(status.legacy.terminals, 2);
  assert.equal(status.legacy.errors.total, 3);
  assert.deepEqual(router.getStatus(), status);

  legacyStats = {
    terminals: 2,
    errors: { total: 4, unique: 1, top: [{ scope: 'transport:frame', count: 4 }] },
  };
  const refreshed = new Promise((resolve) => router.once('status', resolve));
  legacyWorker.emit('message', { type: 'worker-error', message: 'transport failed' });
  assert.equal((await refreshed).legacy.errors.total, 4);

  await router.terminate();
});

test('headless router refreshes worker error counts on a bounded cadence', async () => {
  const { createHeadlessTerminalRouter } = require('../lib/session-host-manager');
  const legacyWorker = new EventEmitter();
  let total = 0;
  legacyWorker.postMessage = (message) => {
    if (message.type !== 'get-status') return;
    setImmediate(() => legacyWorker.emit('message', {
      type: 'headless-status',
      requestId: message.requestId,
      stats: { errors: { total } },
    }));
  };
  legacyWorker.terminate = () => Promise.resolve(0);
  const sessionHostManager = new EventEmitter();
  sessionHostManager.postHeadlessMessage = () => false;
  sessionHostManager.terminateAll = () => {};
  const router = createHeadlessTerminalRouter({
    legacyWorker,
    sessionHostManager,
    statusRefreshMs: 10,
  });

  try {
    await router.refreshStatus();
    assert.equal(router.getStatus().legacy.errors.total, 0);
    total = 3;
    const status = await waitForRouterStatus(
      router,
      (next) => next?.legacy?.errors?.total === 3,
    );
    assert.equal(status.legacy.errors.total, 3);
    assert.ok(status.updated_at > 0);
  } finally {
    await router.terminate();
  }
});

test('server primes and exposes the headless error snapshot on health', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const health = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'health.js'), 'utf8');
  assert.match(source, /headlessWorker\.refreshStatus\(\)\.catch\(errorSink\.tail\('headless-worker:status'\)\)/);
  assert.match(health, /headless_worker:\s*_deps\.headlessWorker\.getStatus\(\)/);
});
