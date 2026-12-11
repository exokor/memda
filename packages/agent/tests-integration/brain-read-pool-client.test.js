'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, execFileSync } = require('node:child_process');

const { waitFor } = require('../../../tools/wait-for');
const { BrainReadPoolClient } = require('../lib/brain-read-pool-client');

function makeFakeWorker(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-read-pool-'));
  const workerPath = path.join(dir, 'fake-read-worker.js');
  fs.writeFileSync(workerPath, script);
  return {
    workerPath,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const READ_WORKER = `
  const slot = Number(process.env.MEMDA_BRAIN_READ_SLOT || 0);
  let completed = 0;
  process.send({ type: 'ready', status: { ready: true, slot } });
  process.on('message', (msg) => {
    if (msg.type === 'close') {
      process.send({ type: 'closed' });
      process.disconnect();
      return;
    }
    if (msg.type !== 'request') return;
    completed += 1;
    process.send({
      type: 'status',
      status: { ready: true, completed, pending: 0, active: null, slot },
    });
    process.send({
      type: 'response',
      requestId: msg.requestId,
      result: { op: msg.op, payload: msg.payload || {}, slot },
    });
  });
`;

test('BrainReadPoolClient reserves the interactive process from bulk reads', async () => {
  const fake = makeFakeWorker(READ_WORKER);
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const first = await pool.getBrainStats();
    const second = await pool.listSessions({ limit: 5 });
    const bulk = await pool.searchMemories({ q: 'bulk' });
    assert.equal(first.op, 'getBrainStats');
    assert.equal(second.op, 'listSessions');
    assert.equal(first.slot, 0);
    assert.equal(second.slot, 0);
    assert.equal(bulk.slot, 1);
    assert.equal(pool.getStatus().workers.length, 2);
    assert.equal(pool.getStatus().workers[0].latencyClass, 'interactive');
    assert.equal(pool.getStatus().workers[1].latencyClass, 'bulk');
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

test('BrainReadPoolClient sends search reads through the heavy path', async () => {
  const fake = makeFakeWorker(READ_WORKER);
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const result = await pool.searchMemories({ q: 'test' });
    assert.equal(result.op, 'searchMemories');
    assert.equal(result.payload.q, 'test');
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

test('BrainReadPoolClient exposes runtime event history as a typed read op', async () => {
  const fake = makeFakeWorker(READ_WORKER);
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const result = await pool.listRuntimeEvents({ session_id: 'session-1', limit: 10 });
    assert.equal(result.op, 'listRuntimeEvents');
    assert.equal(result.payload.session_id, 'session-1');
    assert.equal(result.payload.limit, 10);
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

test('BrainReadPoolClient rejects oversized requests before IPC', async () => {
  const fake = makeFakeWorker(READ_WORKER);
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    maxRequestBytes: 256,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(
      pool.listSessions({ cursor: 'x'.repeat(2048) }),
      (error) => error.code === 'MEMDA_QUERY_REQUEST_TOO_LARGE',
    );
    assert.equal(pool.getStatus().queuedBytes, 0);
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

test('BrainReadPoolClient bounds startup and reaps never-ready query processes', async () => {
  const fake = makeFakeWorker('setInterval(() => {}, 1000);\n');
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    /* timing-keep: the never-ready child emits no event that could end the start, so the startup timer is the only racer */
    startupTimeoutMs: 100,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(pool.start(), (error) => error.code === 'MEMDA_QUERY_SERVICE_START_TIMEOUT');
    assert.ok(pool.getStatus().workers.every((worker) => worker.pid == null && worker.ready === false));
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

test('BrainReadPoolClient bounds queued interactive work', async () => {
  const delayed = makeFakeWorker(`
    const slot = Number(process.env.MEMDA_BRAIN_READ_SLOT || 0);
    process.send({ type: 'ready', status: { ready: true, slot } });
    process.on('message', (msg) => {
      if (msg.type === 'close') { process.send({ type: 'closed' }); process.disconnect(); return; }
      if (msg.type !== 'request') return;
      setTimeout(() => process.send({ type: 'response', requestId: msg.requestId, result: { slot } }), 80);
    });
  `);
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: delayed.workerPath,
    size: 2,
    maxPendingPerWorker: 1,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const first = pool.getBrainStats();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await assert.rejects(
      pool.listSessions({ limit: 1 }),
      (error) => error.code === 'MEMDA_QUERY_QUEUE_FULL' && error.retryAfterMs > 0,
    );
    await first;
  } finally {
    await pool.close();
    delayed.cleanup();
  }
});

test('query child projects API status and rejects a 50 MiB result before main-process delivery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-query-service-db-'));
  const dbPath = path.join(dir, 'brain.db');
  const previousEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  const brain = require('../brain');
  brain.initDb(dbPath);
  brain.setKv('memda_provider', 'anthropic');
  brain.setKv('memda_model', 'claude-sonnet-4-5');
  brain.setKv('service_alerts', JSON.stringify([
    { id: 'reader-alert', service: 'ai_provider', type: 'auth', message: 'stored alert' },
  ]));
  brain.setKv('provider_health_status', JSON.stringify({
    'anthropic:claude-sonnet-4-5': {
      provider: 'anthropic', model: 'claude-sonnet-4-5', status: 'healthy',
      checked_at: new Date().toISOString(),
    },
  }));
  brain.updateModelRoutingPolicy('default', { mode: 'strict', seeded_at: '2026-09-01T00:00:00.000Z' });
  brain.replaceModelRoutingPolicyRoutes('default', 'effective', [
    { provider_type: 'ollama', runtime_type: 'ollama', model: 'llama3', role: 'primary', enabled: 1 },
    { provider_type: 'anthropic', runtime_type: 'anthropic', model: 'claude-sonnet-4-5', role: 'fallback', enabled: 1 },
  ]);
  brain.closeDb(true);
  if (previousEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbedded;
  const pool = new BrainReadPoolClient({
    dbPath,
    size: 2,
    maxResultBytes: 1024 * 1024,
    testOps: true,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await pool.start();
    assert.notEqual(pool.getStatus().workers[0].pid, process.pid);
    const statusSnapshot = await pool.getApiStatusSnapshot();
    assert.equal(statusSnapshot.runtime_provider_model.provider, 'anthropic');
    assert.equal(statusSnapshot.runtime_provider_model.model,
      require('../llm/client').resolveCompatibleModel('claude-sonnet-4-5', 'anthropic'));
    assert.deepEqual(statusSnapshot.service_status.alerts, [
      { id: 'reader-alert', service: 'ai_provider', type: 'auth', message: 'stored alert' },
    ]);
    assert.ok(statusSnapshot.service_status.summary);
    assert.deepEqual(statusSnapshot.fallback_routes, [{ id: 'ollama', runtime_type: 'ollama' }]);
    // The small payload round-trips with its wire metrics, and the 50 MiB payload
    // is refused with MEMDA_QUERY_RESULT_TOO_LARGE.
    const small = await pool.request('__testLargeResult', { bytes: 1024 }, { heavy: true });
    const metrics = pool.getStatus().workers[1].lastMetrics;
    await assert.rejects(
      pool.request('__testLargeResult', { bytes: 50 * 1024 * 1024 }, { heavy: true }),
      (error) => error.code === 'MEMDA_QUERY_RESULT_TOO_LARGE',
    );
    assert.equal(small.value.length, 1024);
    for (const field of ['handlerMs', 'encodeMs', 'transferMs', 'decodeMs']) {
      assert.equal(typeof metrics[field], 'number', `${field} must be measured`);
    }
    assert.equal(metrics.legacyWire, false);
    // The error code alone does not say WHERE the refusal happened: the parent
    // raises the same code for a result it decoded (lib/brain-read-pool-client.js
    // 'response' handler -> decodeIpcResult) or measured (_finishRequest's
    // resultBytes > maxResultBytes). The child's own counters do say: it counts a
    // refusal in `rejected` and a result it encoded and sent in `completed`
    // (workers/brain-read-worker.js `_respond`), and the client merges those
    // counters from the child's status frames ('status' handler). A refusal in the
    // parent is only reachable after the child encoded and sent that result, so
    // the main-process paths would read completed=3/rejected=0 here instead.
    // This third 1 KiB request on the same child can only be answered after the
    // child's status frame for the refusal, so the counters need no delay to read.
    await pool.request('__testLargeResult', { bytes: 1024 }, { heavy: true });
    const child = pool.getStatus().workers[1];
    assert.equal(child.rejected, 1, 'the child refused the oversized result itself, before sending it');
    assert.equal(child.completed, 2, 'only the results the child encoded and sent count as completed');
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MEMDA read-cap env overrides are reflected by both client and child', async () => {
  const fake = makeFakeWorker(`
    process.send({ type: 'ready', status: { ready: true } });
    process.on('message', (msg) => {
      if (msg.type === 'close') { process.send({ type: 'closed' }); process.disconnect(); return; }
      if (msg.type !== 'request') return;
      process.send({
        type: 'response',
        requestId: msg.requestId,
        result: {
          maxResultBytes: Number(process.env.MEMDA_BRAIN_READ_WORKER_MAX_RESULT_BYTES),
        },
      });
    });
  `);
  const previousResult = process.env.MEMDA_BRAIN_READ_MAX_RESULT_BYTES;
  const previousRequest = process.env.MEMDA_BRAIN_READ_MAX_REQUEST_BYTES;
  process.env.MEMDA_BRAIN_READ_MAX_RESULT_BYTES = '2097152';
  process.env.MEMDA_BRAIN_READ_MAX_REQUEST_BYTES = '524288';
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    maxResultBytes: 1024,
    maxRequestBytes: 1024,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const result = await pool.getBrainStats();
    assert.equal(result.maxResultBytes, 2097152);
    assert.equal(pool.getStatus().workers[0].limits.maxResultBytes, 2097152);
    assert.equal(pool.getStatus().workers[0].limits.maxRequestBytes, 524288);
  } finally {
    await pool.close();
    fake.cleanup();
    if (previousResult === undefined) delete process.env.MEMDA_BRAIN_READ_MAX_RESULT_BYTES;
    else process.env.MEMDA_BRAIN_READ_MAX_RESULT_BYTES = previousResult;
    if (previousRequest === undefined) delete process.env.MEMDA_BRAIN_READ_MAX_REQUEST_BYTES;
    else process.env.MEMDA_BRAIN_READ_MAX_REQUEST_BYTES = previousRequest;
  }
});

test('result high-water status records the top ops and warns once per op per boot', async () => {
  const fake = makeFakeWorker(`
    process.send({ type: 'ready', status: { ready: true } });
    process.on('message', (msg) => {
      if (msg.type === 'close') { process.send({ type: 'closed' }); process.disconnect(); return; }
      if (msg.type !== 'request') return;
      process.send({
        type: 'response',
        requestId: msg.requestId,
        result: { ok: true },
        metrics: { resultBytes: Number(msg.payload.bytes) || 0 },
      });
    });
  `);
  const incidents = [];
  const warnings = [];
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    maxResultBytes: 2000,
    recordIncident(type, details) {
      incidents.push({ type, ...details });
      throw new Error('incident sink unavailable');
    },
    logger: { log() {}, warn(...args) { warnings.push(args.join(' ')); }, error() {} },
  });
  try {
    await pool.request('nearCap', { bytes: 1600 });
    await pool.request('nearCap', { bytes: 1800 });
    await pool.request('small', { bytes: 100 });
    assert.deepEqual(pool.getStatus().highWaterByOp.nearCap, {
      resultBytes: 1800,
      maxResultBytes: 2000,
    });
    assert.equal(incidents.length, 1);
    assert.deepEqual(incidents[0], {
      type: 'brain_read_result_headroom',
      op: 'nearCap',
      resultBytes: 1600,
      maxResultBytes: 2000,
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /incident sink unavailable/);
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

test('a model-admin read keys its high-water mark and headroom incident by pathname, without the query string', async () => {
  const fake = makeFakeWorker(`
    process.send({ type: 'ready', status: { ready: true } });
    process.on('message', (msg) => {
      if (msg.type === 'close') { process.send({ type: 'closed' }); process.disconnect(); return; }
      if (msg.type !== 'request') return;
      process.send({
        type: 'response',
        requestId: msg.requestId,
        result: { ok: true },
        metrics: { resultBytes: Number(msg.payload.payload.bytes) || 0 },
      });
    });
  `);
  const incidents = [];
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    maxResultBytes: 2000,
    recordIncident(type, details) { incidents.push({ type, ...details }); },
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await pool.apiRead('modelAdminRequest', { path: '/api/models/pricing?page_size=500&page_token=abc', bytes: 1800 });
    await pool.apiRead('modelAdminRequest', { path: '/api/models/registry?page_size=500', bytes: 100 });
    await pool.apiRead('chatFallbackRegistry', { bytes: 50 });
    const status = pool.getStatus().highWaterByOp;
    assert.deepEqual(status['modelAdminRequest /api/models/pricing'], { resultBytes: 1800, maxResultBytes: 2000 });
    assert.deepEqual(status['modelAdminRequest /api/models/registry'], { resultBytes: 100, maxResultBytes: 2000 });
    assert.ok(status.chatFallbackRegistry, 'other apiRead ops keep their bare operation name');
    assert.equal(status.modelAdminRequest, undefined);
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].op, 'modelAdminRequest /api/models/pricing');

    // Deep paths collapse after the first four segments.
    await pool.apiRead('modelAdminRequest', { path: '/api/models/workflows/abc123/runs/extra?x=1', bytes: 10 });
    await pool.apiRead('modelAdminRequest', { path: '/api/models/workflows/other-id/runs', bytes: 10 });
    assert.ok(pool._highWaterByOp['modelAdminRequest /api/models/workflows/abc123/*']);
    assert.ok(pool._highWaterByOp['modelAdminRequest /api/models/workflows/other-id/*']);
    assert.equal(Object.keys(pool._highWaterByOp).some((key) => key.includes('extra') || key.includes('runs')), false);
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

test('once the metric map holds 256 keys, further model-admin routes fold into modelAdminRequest (other)', async () => {
  const fake = makeFakeWorker(`
    process.send({ type: 'ready', status: { ready: true } });
    process.on('message', (msg) => {
      if (msg.type === 'close') { process.send({ type: 'closed' }); process.disconnect(); return; }
      if (msg.type !== 'request') return;
      process.send({ type: 'response', requestId: msg.requestId, result: { ok: true }, metrics: { resultBytes: 10 } });
    });
  `);
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db', workerPath: fake.workerPath, size: 1, maxResultBytes: 2000,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    for (let i = 0; i < 260; i += 1) await pool.apiRead('modelAdminRequest', { path: `/api/models/route-${i}` });
    const keys = Object.keys(pool._highWaterByOp);
    assert.ok(keys.length <= 257, `metric map holds ${keys.length} keys`);
    assert.ok(keys.includes('modelAdminRequest (other)'));
    await pool.apiRead('modelAdminRequest', { path: '/api/models/route-0' });
    assert.ok(keys.includes('modelAdminRequest /api/models/route-0'), 'an existing key keeps updating');
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

// A single-slot fake worker that runs ONE task at a time (the real worker's
// _pump contract): a request arriving while another runs is queued. It posts
// worker status with `activeRequestId` right before running a task — exactly
// the real workers/brain-read-worker.js contract.
const SLOW_WORKER = `
  const slot = Number(process.env.MEMDA_BRAIN_READ_SLOT || 0);
  process.send({ type: 'ready', status: { ready: true, slot, activeRequestId: null } });
  let active = null;
  const queue = [];
  function pump() {
    if (active) return;
    const task = queue.shift();
    if (!task) return;
    active = task;
    process.send({ type: 'status', status: { ready: true, slot, activeRequestId: task.requestId, running: true } });
    setTimeout(() => {
      active = null;
      process.send({ type: 'response', requestId: task.requestId, result: { ok: true, op: task.op, slot } });
      process.send({ type: 'status', status: { ready: true, slot, activeRequestId: null, running: false } });
      pump();
    }, Number(task.payload.durationMs) || 1000);
  }
  process.on('message', (msg) => {
    if (msg.type === 'close') { process.send({ type: 'closed' }); process.disconnect(); return; }
    if (msg.type !== 'request') return;
    queue.push(msg);
    pump();
  });
`;

test('a queued request timing out behind an active one rejects alone and never kills the worker', async () => {
  const fake = makeFakeWorker(SLOW_WORKER);
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    // Both requests are non-heavy, so both land on the interactive slot-0 child.
    await pool.start();
    const pidBefore = pool.getStatus().workers[0].pid;
    assert.ok(pidBefore, 'worker 0 must be running');

    // Active request: 3 s handler; its own deadline is the production default,
    // which is far away.
    const active = pool.request('slowActive', { durationMs: 3000 });
    // Queued request: a 2 s deadline it cannot meet. Both are posted in the same
    // synchronous turn, so the child's own 3 s handler is the only thing that can
    // free the slot — it cannot answer this one before its deadline.
    /* timing-keep: posted with the 3 s active request in the same tick, so the child cannot free its slot before the 2 s deadline */
    const queued = pool.request('slowQueued', { durationMs: 3000 }, { timeoutMs: 2000 });
    await waitFor(
      () => pool.getStatus().workers[0].activeRequestId != null,
      { label: 'worker reports activeRequestId' },
    );
    await assert.rejects(
      queued,
      (error) => error.code === 'MEMDA_QUERY_TIMEOUT' && error.op === 'slowQueued',
    );

    // The worker was NOT retired: same pid, still ready, and the active request resolves.
    assert.equal(pool.getStatus().workers[0].pid, pidBefore, 'queued timeout must not kill the child');
    assert.equal(pool.getStatus().workers[0].ready, true);
    const result = await active;
    assert.equal(result.ok, true);
    assert.equal(result.op, 'slowActive');
    assert.equal(pool.getStatus().workers[0].pid, pidBefore, 'child must survive the queued timeout');
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

test('an active request past its own deadline retires the worker and names the real cause for the collateral rejects', async () => {
  const fake = makeFakeWorker(SLOW_WORKER);
  const pool = new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await pool.start();
    const pidBefore = pool.getStatus().workers[0].pid;
    assert.ok(pidBefore, 'worker 0 must be running');

    // The active request blows through its own short deadline. Capture both
    // rejections up front so neither surfaces as an unhandled rejection.
    /* timing-keep: the child's own 5 s handler gates the answer, so the 800 ms deadline cannot lose */
    const active = pool.request('slowActive', { durationMs: 5000 }, { timeoutMs: 800 }).then(() => null, (error) => error);
    // A second request sits in the queue behind it. Its 8 s deadline is never the
    // first timer to expire in this process: the 800 ms deadline above is armed
    // in the same tick and retires the slot long before it.
    /* timing-keep: the 800 ms retire is armed in this same tick and always expires before 8 s */
    const collateral = pool.request('slowQueued', { durationMs: 200 }, { timeoutMs: 8000 }).then(() => null, (error) => error);

    const activeError = await active;
    assert.equal(activeError?.code, 'MEMDA_QUERY_TIMEOUT');
    assert.equal(activeError.op, 'slowActive');
    assert.equal(activeError.retryAfterMs, 500);
    // The collateral reject names the op that actually caused the retire, not its own timeout.
    const collateralError = await collateral;
    assert.equal(collateralError?.code, 'MEMDA_QUERY_WORKER_RETIRED');
    assert.match(collateralError.message, /slowActive exceeded 800ms/);
    assert.equal(collateralError.retryAfterMs, 500);
    assert.equal(collateralError.causeOp, 'slowActive');

    // The child was terminated: pid cleared, slot no longer ready.
    assert.equal(pool.getStatus().workers[0].pid, null, 'over-deadline active request must retire the child');
    assert.equal(pool.getStatus().workers[0].ready, false);
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

// A brain read slot's failed start is a half-open breaker with jittered
// backoff, not a re-fork per request. These tests count forks by having the
// fake worker append its slot number to a marker file before it does anything
// else (the marker-file technique from brain-query-service-boot.test.js).
function withForkMarker(script, markerPath) {
  return `const fs = require('node:fs');\n`
    + `try { fs.appendFileSync(${JSON.stringify(markerPath)}, String(Number(process.env.MEMDA_BRAIN_READ_SLOT || 0)) + '\\n'); } catch {}\n`
    + `${script}`;
}

function forkCount(markerPath, slot) {
  try {
    return fs.readFileSync(markerPath, 'utf8').split('\n').filter((line) => line === String(slot)).length;
  } catch {
    return 0;
  }
}

// Every fake pool in this block: the child exits before it is ready, so
// the slot's start() always fails (failStart -> MEMDA_QUERY_SERVICE_EXITED).
const EXIT_BEFORE_READY = 'process.exit(3);\n';
const STUB_LOGGER = { log() {}, warn() {}, error() {} };
// Stub the jitter draw so the first window is deterministic and non-trivial:
// floor(0.999 * 500) = 499 ms.
const STUB_RANDOM = () => 0.999;

// Every start here ends on the child's own exit, and every read ends on a status
// frame, so the pool keeps its production startup/request deadlines.
function makeStubPool(fake, options = {}) {
  return new BrainReadPoolClient({
    dbPath: '/tmp/example-memda-brain.db',
    workerPath: fake.workerPath,
    size: 2,
    logger: STUB_LOGGER,
    ...options,
  });
}

test('a failed start opens a backoff window and in-window reads never re-fork the slot', async (t) => {
  const fake = makeFakeWorker('');
  const marker = path.join(path.dirname(fake.workerPath), 'forks.marker');
  fs.writeFileSync(fake.workerPath, withForkMarker(EXIT_BEFORE_READY, marker));
  t.mock.method(Math, 'random', STUB_RANDOM);
  const pool = makeStubPool(fake);
  try {
    await assert.rejects(pool.start(), (error) => error.code === 'MEMDA_QUERY_SERVICE_EXITED');
    assert.equal(forkCount(marker, 0), 1, 'the pool start forked slot 0 exactly once');

    const errors = await Promise.all(Array.from({ length: 20 }, () => (
      pool.apiRead('x', {}).then(() => null, (error) => error)
    )));
    for (const error of errors) {
      assert.ok(error instanceof Error, 'every in-window read must reject');
      assert.equal(error.code, 'MEMDA_QUERY_SERVICE_UNAVAILABLE');
      assert.ok(error.retryAfterMs > 0, 'the refusal carries the remaining window');
    }
    assert.equal(forkCount(marker, 0), 1, '20 in-window reads must not fork slot 0 again');
    assert.equal(pool.getStatus().workers[0].start_failures, 1);
  } finally {
    t.mock.restoreAll();
    await pool.close();
    fake.cleanup();
  }
});

test('after the window the next read is the trial start and re-arms the slot', async (t) => {
  const fake = makeFakeWorker('');
  const marker = path.join(path.dirname(fake.workerPath), 'forks.marker');
  fs.writeFileSync(fake.workerPath, withForkMarker(EXIT_BEFORE_READY, marker));
  t.mock.method(Math, 'random', STUB_RANDOM);
  const pool = makeStubPool(fake);
  try {
    await assert.rejects(pool.start(), (error) => error.code === 'MEMDA_QUERY_SERVICE_EXITED');
    assert.equal(forkCount(marker, 0), 1);

    // Wait for the window to elapse — never a bare sleep-assert. The
    // wait carries no deadline: the hang guard bounds a window that never opens.
    await waitFor(
      () => {
        const worker = pool.getStatus().workers[0];
        return worker.backoff_until === null || Date.parse(worker.backoff_until) <= Date.now();
      },
      { intervalMs: 10, label: 'slot 0 backoff window elapses' },
    );

    // Swap in a healthy worker at the SAME path: the next read is the trial.
    fs.writeFileSync(fake.workerPath, withForkMarker(READ_WORKER, marker));
    const result = await pool.apiRead('status', {});
    assert.equal(result.slot, 0);
    assert.equal(result.op, 'apiRead');
    assert.equal(forkCount(marker, 0), 2, 'the trial read forks slot 0 exactly once');

    const compact = pool.getStatus({ compact: true }).workers[0];
    assert.equal(compact.start_failures, 0, 'a ready slot clears the failure count');
    assert.equal(compact.backoff_until, null, 'a ready slot is not backing off');
    assert.equal(compact.ready, true);
  } finally {
    t.mock.restoreAll();
    await pool.close();
    fake.cleanup();
  }
});

test('consecutive failed starts cap the jittered window at 30 s', async (t) => {
  // FAKE Date: the window is production arithmetic over two clock reads, so
  // freezing the clock turns `remaining` into the exact jittered value instead of
  // a real-time measurement.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const fake = makeFakeWorker('');
  const marker = path.join(path.dirname(fake.workerPath), 'forks.marker');
  fs.writeFileSync(fake.workerPath, withForkMarker(EXIT_BEFORE_READY, marker));
  t.mock.method(Math, 'random', STUB_RANDOM);
  const pool = makeStubPool(fake);
  try {
    const slot = pool._workers[0];
    for (let i = 0; i < 20; i += 1) {
      slot._backoffUntil = 0; // test-only reset so the next start takes the trial path
      await assert.rejects(slot.start(), (error) => error.code === 'MEMDA_QUERY_SERVICE_EXITED');
      assert.equal(slot._startFailures, i + 1, `failure ${i + 1} must be counted`);
      const remaining = slot._backoffUntil - Date.now();
      assert.ok(remaining > 0, `failure ${i + 1} must open a window`);
      assert.ok(remaining <= 30_000, `window ${remaining}ms must stay at or below the 30 s cap`); /* fake-clock: frozen Date makes the window exact */
    }
    assert.equal(forkCount(marker, 0), 20, 'each trial start forks exactly once');
  } finally {
    t.mock.restoreAll();
    await pool.close();
    fake.cleanup();
  }
});

test('one slot failing at pool start does not retire a healthy sibling', async (t) => {
  const fake = makeFakeWorker('');
  const marker = path.join(path.dirname(fake.workerPath), 'forks.marker');
  fs.writeFileSync(fake.workerPath, withForkMarker(`
    if (Number(process.env.MEMDA_BRAIN_READ_SLOT || 0) === 1) process.exit(3);
    ${READ_WORKER}
  `, marker));
  const pool = makeStubPool(fake);
  try {
    await assert.rejects(pool.start(), (error) => error.code === 'MEMDA_QUERY_SERVICE_EXITED');
    const before = pool.getStatus().workers[0];
    assert.equal(before.ready, true, 'slot 0 started and must stay ready');
    assert.ok(before.pid, 'slot 0 keeps its child');
    assert.equal(forkCount(marker, 0), 1);

    const result = await pool.apiRead('x', {});
    assert.equal(result.slot, 0);
    assert.equal(forkCount(marker, 0), 1, 'the healthy slot answers without a new fork');
    assert.equal(pool.getStatus().workers[0].pid, before.pid, 'same child, never retired');
  } finally {
    await pool.close();
    fake.cleanup();
  }
});

test('status reports start_failures, backoff_until and last_start_error in both forms', async (t) => {
  const fake = makeFakeWorker('');
  const marker = path.join(path.dirname(fake.workerPath), 'forks.marker');
  fs.writeFileSync(fake.workerPath, withForkMarker(EXIT_BEFORE_READY, marker));
  t.mock.method(Math, 'random', STUB_RANDOM);
  const pool = makeStubPool(fake);
  try {
    await assert.rejects(pool.start(), (error) => error.code === 'MEMDA_QUERY_SERVICE_EXITED');

    for (const options of [{}, { compact: true }]) {
      const worker = pool.getStatus(options).workers[0];
      assert.ok('start_failures' in worker, 'start_failures present');
      assert.ok('backoff_until' in worker, 'backoff_until present');
      assert.ok('last_start_error' in worker, 'last_start_error present');
    }

    const full = pool.getStatus().workers[0];
    assert.equal(full.start_failures, 1);
    assert.equal(typeof full.backoff_until, 'string', 'a failed start reports an open window');
    assert.equal(new Date(full.backoff_until).toISOString(), full.backoff_until, 'backoff_until is ISO-8601');
    assert.equal(full.last_start_error.code, 'MEMDA_QUERY_SERVICE_EXITED');
    assert.equal(typeof full.last_start_error.message, 'string');
    assert.equal(new Date(full.last_start_error.at).toISOString(), full.last_start_error.at, 'at is ISO-8601');
  } finally {
    t.mock.restoreAll();
    await pool.close();
    fake.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// The worker's result-size handoff parses its env through the shared
// lib/env-flags.js seam (`intFlag(name, 0)`) instead of a raw process.env read, so the
// contents of the setting must not move. This drives the REAL worker directly (bypassing the
// pool client, which clamps its own option to >= 1024 and so cannot express '0' or garbage)
// and reads the cap the child actually enforced out of its refusal payload.
// ---------------------------------------------------------------------------------------------

const REAL_WORKER_PATH = path.join(__dirname, '..', 'workers', 'brain-read-worker.js');

function realWorkerDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-read-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'brain.db');
  const previousEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  const brain = require('../brain');
  brain.initDb(dbPath);
  brain.closeDb(true);
  if (previousEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbedded;
  return dbPath;
}

// One real worker, one `__testLargeResult` request, resolved with the response it sent back.
function runWorkerCapCase({ dbPath, envValue, bytes }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      CTM_PROCESS_ROLE: '',
      MEMDA_PROCESS_ROLE: 'brain-query-service',
      MEMDA_BRAIN_OPEN: 'readonly',
      MEMDA_BRAIN_READ_DB_PATH: dbPath,
      MEMDA_BRAIN_READ_SLOT: '0',
      MEMDA_BRAIN_READ_CLASS: 'interactive',
      MEMDA_QUERY_TEST_OPS: '1',
      MEMDA_DB_SHADOW_SAMPLE: '0',
    };
    delete env.MEMDA_BRAIN_READ_WORKER_MAX_RESULT_BYTES;
    if (envValue !== undefined) env.MEMDA_BRAIN_READ_WORKER_MAX_RESULT_BYTES = envValue;
    const child = fork(REAL_WORKER_PATH, [], {
      cwd: path.resolve(__dirname, '..'),
      env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'json',
    });
    let settled = false;
    const timer = setTimeout(() => settle(new Error('brain-read-worker did not answer within 20s'), true), 20_000);
    function settle(value, isError = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeAllListeners();
      child.kill();
      if (isError) reject(value);
      else resolve(value);
    }
    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        child.send({ type: 'request', requestId: 'cap-1', op: '__testLargeResult', payload: { bytes } });
        return;
      }
      if (msg.type === 'fatal') {
        settle(new Error(`brain-read-worker reported fatal: ${msg.message}`), true);
        return;
      }
      if (msg.type === 'response') {
        settle({ error: msg.error || null, metrics: msg.metrics || null, encoded: msg.encodedResult !== undefined });
      }
    });
    child.on('exit', (code) => settle(new Error(`brain-read-worker exited before answering (code ${code})`), true));
  });
}

test('the worker result-size handoff keeps its parse semantics under intFlag', async (t) => {
  const dbPath = realWorkerDb(t);
  const ONE_MIB = 1024 * 1024;
  // `Number(raw) || 1024 * 1024`, clamped up to 1024, is the behavior that must not move.
  const cases = [
    { label: 'unset -> 1 MiB', envValue: undefined, under: 2000, over: 2 * ONE_MIB, cap: ONE_MIB },
    { label: "'0' -> 1 MiB", envValue: '0', under: 2000, over: 2 * ONE_MIB, cap: ONE_MIB },
    { label: "'abc' -> 1 MiB", envValue: 'abc', under: 2000, over: 2 * ONE_MIB, cap: ONE_MIB },
    { label: "'2048' -> 2048", envValue: '2048', under: 1000, over: 4000, cap: 2048 },
    { label: "'100' -> clamped up to 1024", envValue: '100', under: null, over: 2000, cap: 1024 },
  ];
  for (const entry of cases) {
    await t.test(entry.label, async () => {
      if (entry.under !== null) {
        const accepted = await runWorkerCapCase({ dbPath, envValue: entry.envValue, bytes: entry.under });
        assert.equal(accepted.error, null, `${entry.label}: ${entry.under} bytes must be under the cap`);
        assert.ok(accepted.encoded, 'an accepted result arrives encoded');
        assert.ok(accepted.metrics.resultBytes <= entry.cap, 'the accepted result is within the cap');
      }
      const refused = await runWorkerCapCase({ dbPath, envValue: entry.envValue, bytes: entry.over });
      assert.ok(refused.error, `${entry.label}: ${entry.over} bytes must exceed the cap`);
      assert.equal(refused.error.code, 'MEMDA_QUERY_RESULT_TOO_LARGE');
      assert.equal(refused.error.maxResultBytes, entry.cap, `${entry.label}: enforced cap`);
    });
  }
});

// The pool-size clamp used to forbid 1 outright, so the
// small profile's one brain-read worker was impossible. A caller's explicit value
// (options.size, or MEMDA_BRAIN_READ_POOL_SIZE the constructor passes through)
// still floors at 2; only the profile may ask for 1. The profile is injected via
// the CHILD's env (the module memoizes its default profile once per process).
test('the brain-read pool size comes from the memory profile; an explicit env value still wins with a min-2 floor', () => {
  const clientPath = path.resolve(__dirname, '..', 'lib', 'brain-read-pool-client');
  const script = [
    `const { BrainReadPoolClient } = require(${JSON.stringify(clientPath)});`,
    "const pool = new BrainReadPoolClient({ dbPath: '/tmp/example-memda-brain.db', logger: { log() {}, warn() {}, error() {} } });",
    'process.stdout.write(JSON.stringify({ size: pool.size, workers: pool.getStatus().workers.length }));',
  ].join('\n');
  const resolve = (extraEnv = {}) => {
    const env = { ...process.env };
    delete env.MEMDA_BRAIN_READ_POOL_SIZE;
    delete env.MEMDA_MEMORY_PROFILE;
    Object.assign(env, extraEnv);
    const out = execFileSync(process.execPath, ['-e', script], {
      cwd: path.resolve(__dirname, '..'),
      env,
      encoding: 'utf8',
    });
    return JSON.parse(out);
  };
  // Small profile: one worker is now allowed.
  assert.deepEqual(resolve({ MEMDA_MEMORY_PROFILE: 'small' }), { size: 1, workers: 1 });
  // Standard profile: today's default of 2 is unchanged.
  assert.deepEqual(resolve({ MEMDA_MEMORY_PROFILE: 'standard' }), { size: 2, workers: 2 });
  // The env override wins over the profile...
  assert.deepEqual(resolve({ MEMDA_MEMORY_PROFILE: 'small', MEMDA_BRAIN_READ_POOL_SIZE: '3' }), { size: 3, workers: 3 });
  // ...and an explicit value keeps the min-2 floor even when it asks for 1.
  assert.deepEqual(resolve({ MEMDA_BRAIN_READ_POOL_SIZE: '1' }), { size: 2, workers: 2 });
  assert.deepEqual(resolve({ MEMDA_MEMORY_PROFILE: 'small', MEMDA_BRAIN_READ_POOL_SIZE: '1' }), { size: 2, workers: 2 });
});
