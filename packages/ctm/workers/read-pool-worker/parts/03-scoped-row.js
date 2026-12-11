'use strict';
const S = require('../state');
const parseJson = require('./02-parse-json');
const v8 = require('node:v8');



function _scopedRowCursorSeedResult(payload) {
  return parseJson._rowCursorSeedResult(payload, true);
}

function _boundedUtf8(value, maxBytes) {
  const buffer = Buffer.from(String(value || ''), 'utf8');
  return buffer.byteLength <= maxBytes
    ? buffer.toString('utf8')
    : buffer.subarray(0, maxBytes).toString('utf8');
}

function _status() {
  return {
    ready: S.ready,
    historyReaderContext: S.historyReaderContext,
    active: S.active?.op || null,
    running: !!S.active,
    pending: S.queue.length,
    enqueued: S.enqueued,
    completed: S.completed,
    failed: S.failed,
    errors: S.errorSink.snapshot(),
    telemetry: _telemetry(),
  };
}

function _telemetry(currentOpBytes = 0) {
  // EMFILE survival (option A): at fd exhaustion this call is what
  // kills the worker — on Linux `process.memoryUsage()`'s rss field is a `uv_resident_set_memory`
  // syscall that opens a procfs fd, so at EMFILE it raises `Error: EMFILE … uv_resident_set_memory`
  // inside the post-op telemetry path (`parts/05-pump.js` calls this after EVERY op) and the worker
  // dies, rejecting its in-flight op. Degrade the memory fields to null instead. A worker thread has
  // no `S`, so there is no fd-evidence ring to note the errno on here; the main side already reports
  // the worker death (`lib/read-pool-worker-handle.js`). Narrow: only EMFILE/ENFILE degrade, every
  // other error is rethrown unchanged.
  let memory = null;
  try {
    memory = process.memoryUsage();
  } catch (err) {
    if (!err || (err.code !== 'EMFILE' && err.code !== 'ENFILE')) throw err;
    memory = null; // HANDLE: skip/degrade this one sample — the memory fields read as null
  }
  return {
    memory: {
      heapUsed: memory?.heapUsed ?? null,
      heapTotal: memory?.heapTotal ?? null,
      external: memory?.external ?? null,
      arrayBuffers: memory?.arrayBuffers ?? null,
      rss: memory?.rss ?? null,
      liveDecoders: S.liveDecoderCount(),
    },
    currentOpBytes: Math.max(0, Number(currentOpBytes) || 0),
    openConnections: S._roDb ? 1 : 0,
    connection: S._roDb ? {
      openAgeMs: Math.max(0, Date.now() - S._roDbOpenedAt),
      opsServed: S._roDbOpsServed,
      path: S._roDbPath,
    } : null,
  };
}

function _perfSample() {
  return { cpu: S._threadCpu(), heap: v8.getHeapStatistics() };
}

// null when attribution is off -- _perfDelta() then returns null and the response carries no
// `perf` field at all.
function _perfStart() {
  return S._perfAttributionOn() ? _perfSample() : null;
}

// `op` rides along so the client can attribute the delta without re-deriving the op from a
// requestId the worker handle may already have released (late responses).
function _perfDelta(start, op) {
  if (!start) return null;
  const cpu = S._threadCpu();
  const heap = v8.getHeapStatistics();
  return {
    op,
    cpuUserUs: cpu.user - start.cpu.user,
    cpuSystemUs: cpu.system - start.cpu.system,
    // Signed on purpose: a delta may be negative (GC ran, or a transferred buffer was neutered).
    heapDeltaBytes: heap.used_heap_size - start.heap.used_heap_size,
    externalDeltaBytes: heap.external_memory - start.heap.external_memory,
  };
}

function _postStatus() {
  try { S.parentPort.postMessage({ type: 'status', status: _status() }); } catch {}
}

function _taskError(task, message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function _isTaskCancelled(task) {
  if (!task) return false;
  if (task.cancelled) return true;
  if (task.deadline > 0 && Date.now() >= task.deadline) return true;
  return !!(task.cancelView && Atomics.load(task.cancelView, 0) !== 0);
}

function _assertTaskLive(task) {
  if (!_isTaskCancelled(task)) return;
  const expired = task?.deadline > 0 && Date.now() >= task.deadline;
  throw _taskError(
    task,
    `Read-pool request ${expired ? 'expired' : 'cancelled'}: ${task?.op || 'unknown'}`,
    expired ? 'CTM_READ_POOL_REQUEST_EXPIRED' : 'CTM_READ_POOL_REQUEST_CANCELLED',
  );
}
exports._scopedRowCursorSeedResult = _scopedRowCursorSeedResult;
exports._boundedUtf8 = _boundedUtf8;
exports._status = _status;
exports._telemetry = _telemetry;
exports._perfSample = _perfSample;
exports._perfStart = _perfStart;
exports._perfDelta = _perfDelta;
exports._postStatus = _postStatus;
exports._taskError = _taskError;
exports._isTaskCancelled = _isTaskCancelled;
exports._assertTaskLive = _assertTaskLive;
