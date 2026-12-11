'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { captureHistoryReaderContext } = require('../lib/read-pool-history-context');
const { resolveBreadcrumbDir, breadcrumbPathFor, testOpsEnabled } = require('../lib/read-pool-breadcrumb');

let worker = null;
let ready = false;
let closing = false;
let workerStatus = null;
let forwardedErrorSignature = '';
const cancelViews = new Map();

function cancelAndClearAllViews() {
  for (const view of cancelViews.values()) Atomics.store(view, 0, 1);
  cancelViews.clear();
}

function send(message) {
  if (process.connected) process.send(message);
}

function processMemory() {
  const memory = process.memoryUsage();
  return {
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    heapTotal: memory.heapTotal,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers,
  };
}

function errorSignature(status) {
  const errors = status?.errors || {};
  return `${Math.max(0, Number(errors.total) || 0)}:${Math.max(0, Number(errors.expectedTotal) || 0)}`;
}

// This is the final point where `resourceLimits` is actually handed to `new Worker`.
// The parent (bulk-read-service-client.js) always sends an explicit, capped
// CTM_BULK_RESOURCE_LIMITS now, but a malformed/missing env value here used to fall back to
// `{}` — an uncapped ~4GB isolate — silently defeating the parent's cap. Fall back to the same
// explicit default cap instead.
function _defaultBulkWorkerResourceLimits() {
  return {
    maxOldGenerationSizeMb: Math.max(64, Number(process.env.CTM_BULK_READ_OLD_MB) || 192),
    maxYoungGenerationSizeMb: Math.max(16, Number(process.env.CTM_BULK_READ_YOUNG_MB) || 48),
  };
}

// Optional bootstrap argument: the parent (bulk-read-service-client.js) may hand this
// process the server boot identity as a single JSON argv element. It is read ONCE here,
// before any worker exists, and it is pure consistency metadata (never a credential and
// never caller payload). A missing or malformed argument simply means "no context": the
// legacy direct fork path is unchanged.
function _captureBootstrapHistoryReaderContext(rawArg) {
  if (typeof rawArg !== 'string' || !rawArg) return null;
  try {
    return captureHistoryReaderContext(JSON.parse(rawArg));
  } catch {
    // expected: a malformed optional bootstrap argument carries no authority; startup,
    // readiness and every existing op stay exactly as they were.
    return null;
  }
}

const historyReaderContext = _captureBootstrapHistoryReaderContext(process.argv[2]);

// The pool forwards its breadcrumb dir on
// argv[3] (argv[2] stays the history context, '' when absent, so the slot stays aligned). A missing
// or malformed argument simply means "resolve the default dir", never an error.
function _captureBreadcrumbDir(rawArg) {
  if (typeof rawArg !== 'string' || !rawArg) return '';
  try {
    const parsed = JSON.parse(rawArg);
    return typeof parsed?.dir === 'string' ? parsed.dir : '';
  } catch {
    // expected: a malformed optional breadcrumb argument carries no authority; the default dir is used
    return '';
  }
}
const breadcrumbDirArg = _captureBreadcrumbDir(process.argv[3]);
const breadcrumbDir = breadcrumbDirArg || resolveBreadcrumbDir({});

function startWorker() {
  let resourceLimits = _defaultBulkWorkerResourceLimits();
  try {
    const raw = process.env.CTM_BULK_RESOURCE_LIMITS;
    if (raw) {
      const parsed = JSON.parse(raw);
      const parsedOldGenMb = Number(parsed?.maxOldGenerationSizeMb);
      if (parsed && typeof parsed === 'object' && Number.isFinite(parsedOldGenMb) && parsedOldGenMb > 0) {
        resourceLimits = parsed;
      }
    }
  } catch {}
  worker = new Worker(path.join(__dirname, 'read-pool-worker.js'), {
    env: { ...process.env, CTM_PROCESS_ROLE: 'bulk-read-worker' },
    resourceLimits,
    // Forwarded verbatim from the immutable module-local capture above -- no IPC
    // handshake, no deferred startup, no change to the request/cancel/shutdown protocol.
    workerData: {
      historyReaderContext,
      // The inner worker's breadcrumb file (this CHILD process's pid), its index,
      // and the test-only op gate.
      breadcrumbPath: breadcrumbPathFor(breadcrumbDir, process.pid, 0),
      workerIndex: 0,
      testOps: testOpsEnabled(),
    },
  });
  worker.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      ready = true;
      workerStatus = message.status || null;
      forwardedErrorSignature = errorSignature(workerStatus);
      // The inner worker's real V8 heap cap, logged from THIS child process to
      // its inherited stderr (the bulk client forks with stdio[2]='inherit'), kind=bulk.
      try {
        const bytes = Number(message.heapSizeLimitBytes);
        const mb = Number.isFinite(bytes) && bytes > 0 ? (bytes / (1024 * 1024)).toFixed(1) : 'unknown';
        // eslint-disable-next-line no-console -- this child has no logger handle; its inherited stderr is ctm.err
        console.error(`[read-pool] worker#0 spawned heap_size_limit_mb=${mb} old=${resourceLimits.maxOldGenerationSizeMb} young=${resourceLimits.maxYoungGenerationSizeMb} kind=bulk`);
      } catch { /* expected: a broken stderr must not fail the child's readiness it reports */ }
      send({
        type: 'ready',
        processMemory: processMemory(),
        workerTelemetry: workerStatus?.telemetry || null,
        workerStatus,
      });
      return;
    }
    if (message.type === 'status') {
      workerStatus = message.status || null;
      const nextSignature = errorSignature(workerStatus);
      if (nextSignature === forwardedErrorSignature) return;
      forwardedErrorSignature = nextSignature;
      send({
        type: 'status',
        processMemory: processMemory(),
        ready,
        workerTelemetry: workerStatus?.telemetry || null,
        workerStatus,
      });
      return;
    }
    if (message.type === 'response') {
      cancelViews.delete(message.requestId);
      const resultBuffer = message.resultBuffer
        ? Buffer.from(message.resultBuffer, message.byteOffset || 0, message.byteLength)
        : null;
      send({
        type: 'response',
        requestId: message.requestId,
        ...(resultBuffer ? { resultBuffer, framedJson: message.framedJson === true } : {
          result: message.result,
          serializedBytes: message.serializedBytes,
        }),
        // Existing worker metadata parity: the inner thread's BUFFERED response already carries an
        // object `resultMetadata` (or null), exactly like the ordinary read-pool worker. Forward it
        // verbatim, and only then, so an absent/null metadata and every plain/error response keep
        // the exact message shape this process sent before.
        ...(resultBuffer && message.resultMetadata && typeof message.resultMetadata === 'object'
          ? { resultMetadata: message.resultMetadata }
          : {}),
        error: message.error,
        processMemory: processMemory(),
        workerTelemetry: message.telemetry || null,
      });
      return;
    }
    if (message.type === 'closed') {
      cancelAndClearAllViews();
      process.exit(0);
    }
  });
  worker.on('error', (error) => {
    cancelAndClearAllViews();
    send({ type: 'fatal', error: error.message, processMemory: processMemory() });
  });
  worker.on('exit', (code) => {
    ready = false;
    cancelAndClearAllViews();
    if (!closing) process.exit(code || 1);
  });
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object' || !worker) return;
  if (message.type === 'request') {
    if (!message.requestId) return;
    const existingView = cancelViews.get(message.requestId);
    if (existingView) {
      Atomics.store(existingView, 0, 1);
      cancelViews.delete(message.requestId);
      worker.postMessage({ type: 'cancel', requestId: message.requestId });
      send({
        type: 'response',
        requestId: message.requestId,
        error: {
          message: 'duplicate bulk read request identifier',
          code: 'CTM_BULK_DUPLICATE_REQUEST',
        },
        processMemory: processMemory(),
      });
      return;
    }
    const cancelBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    cancelViews.set(message.requestId, new Int32Array(cancelBuffer));
    try {
      worker.postMessage({ ...message, cancelBuffer });
    } catch (error) {
      cancelViews.delete(message.requestId);
      send({
        type: 'response',
        requestId: message.requestId,
        error: {
          message: 'bulk read worker dispatch failed',
          code: String(error?.code || 'CTM_BULK_DISPATCH_FAILED'),
        },
        processMemory: processMemory(),
      });
    }
    return;
  }
  if (message.type === 'cancel') {
    const cancelView = cancelViews.get(message.requestId);
    if (cancelView) Atomics.store(cancelView, 0, 1);
    worker.postMessage(message);
    return;
  }
  if (message.type === 'status') {
    send({ type: 'status', processMemory: processMemory(), ready, workerStatus });
    worker.postMessage(message);
    return;
  }
  if (message.type === 'shutdown') {
    closing = true;
    cancelAndClearAllViews();
    worker.postMessage({ type: 'close' });
  }
});
process.once('disconnect', () => {
  cancelAndClearAllViews();
  process.exit(0);
});
process.once('SIGTERM', () => {
  closing = true;
  cancelAndClearAllViews();
  try { worker?.terminate().finally(() => process.exit(0)); } catch { process.exit(0); }
  const timer = setTimeout(() => process.exit(0), 250);
  timer.unref?.();
});

startWorker();
