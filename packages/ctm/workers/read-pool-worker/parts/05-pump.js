'use strict';
const S = require('../state');
const parseJson = require('./02-parse-json');
const scopedRow = require('./03-scoped-row');
const runOp = require('./04-run-op');



function _pump() {
  if (S.active || S.closing) return;
  let task = null;
  while (S.queue.length > 0 && !task) {
    const candidate = S.queue.shift();
    if (scopedRow._isTaskCancelled(candidate)) {
      _postCancelledResponse(candidate);
      continue;
    }
    task = candidate;
  }
  if (!task) {
    scopedRow._postStatus();
    return;
  }
  S.active = task;
  scopedRow._postStatus();
  // The fatal-path breadcrumb. Written
  // synchronously on THIS worker thread BEFORE the op runs, so a V8 fatal OOM (which skips every
  // 'error'/'exit' handler) still leaves the op that was in flight on disk. A no-op when the
  // feature is off (S.breadcrumbPath '').
  S._breadcrumbBusy(task);
  // A test-only op that kills the WHOLE process from inside this worker, proving the
  // breadcrumb survives a V8 fatal abort (which skips every 'error'/'exit' handler). Armed ONLY
  // by workerData.testOps (the client sets it from CTM_READ_POOL_TEST_OPS=1 at spawn) and absent
  // from the static op registry, so a production instance can never reach it. `process.abort()` is
  // NOT supported in a worker thread (Node throws "process.abort() is not supported in workers"), so
  // send SIGABRT to the process instead -- the same fatal, handler-skipping signal a V8 heap OOM
  // raises. The busy record above was already written synchronously before this line.
  if (task.op === '__abortForTest' && S.workerData?.testOps === true) {
    const mode = String(task.payload?.mode || '');
    if (mode === 'fatal') {
      // The FATAL-SHAPE allocation doc measured as fatal on a thread worker (one
      // large contiguous array past the heap cap). V8's fatal OOM handler aborts the process here --
      // no 'error'/'exit' handler runs -- which is exactly what the process-isolated route
      // must contain and what the thread route must not.
      new Array(300_000_000).fill(1);
      // Unreachable while the allocation is fatal. If Node ever makes it graceful, report a typed
      // failure so fail loudly instead of the op silently "succeeding".
      S.failed += 1;
      S.parentPort.postMessage({
        type: 'response', requestId: task.requestId,
        error: parseJson._serializeError(Object.assign(
          new Error('fatal-shape test op survived its allocation'),
          { code: 'CTM_READ_POOL_TEST_OP_SURVIVED' })),
      });
    } else if (mode === 'ok') {
      // A normal response on whatever route the op took -- proves the isolated route
      // re-forks the bulk child after a fatal death and serves the next op.
      S.completed += 1;
      S.parentPort.postMessage({
        type: 'response', requestId: task.requestId,
        result: { pong: true, ts: Number(task.payload?.ts) || 0, testOp: '__abortForTest' },
      });
    } else {
      process.kill(process.pid, 'SIGABRT');
    }
    return;
  }
  // One start sample per executed op; the delta is attached to whichever response
  // (success, size refusal, or error) ends it. Cancelled/never-dispatched requests take the
  // _postCancelledResponse path above and are not ops, so they carry no perf.
  const perfStart = scopedRow._perfStart();
  const postResponse = (message, transferList) => {
    const perf = scopedRow._perfDelta(perfStart, task.op);
    S.parentPort.postMessage(perf ? { ...message, perf } : message, transferList);
  };
  Promise.resolve()
    .then(() => runOp._runOp(task.op, task.payload, task))
    .then((result) => {
      scopedRow._assertTaskLive(task);
      if (result && result.__transfer && Buffer.isBuffer(result.buffer)) {
        if (result.buffer.byteLength > task.maxOutputBytes) {
          const error = new Error(`read-pool output exceeds declared byte bound: ${task.op}`);
          error.code = 'CTM_READ_POOL_OUTPUT_TOO_LARGE';
          S.failed += 1;
          postResponse({
            type: 'response', requestId: task.requestId, error: parseJson._serializeError(error), telemetry: scopedRow._telemetry(),
          });
          return;
        }
        // Zero-copy: transfer the response BYTES (ArrayBuffer) instead of structured-cloning a
        // multi-MB object. transferList moves ownership + neuters our copy (race-free).
        const buf = parseJson._toTransferBuffer(result.buffer);
        S.completed += 1;
        postResponse(
          {
            type: 'response', requestId: task.requestId,
            resultBuffer: buf.buffer, byteOffset: buf.byteOffset, byteLength: buf.byteLength,
            resultMetadata: result.metadata || null,
            framedJson: result.framedJson === true,
            telemetry: scopedRow._telemetry(buf.byteLength),
          },
          [buf.buffer]
        );
      } else {
        const serializedBytes = parseJson._serializedResultBytes(result);
        if (serializedBytes > task.maxOutputBytes) {
          const error = new Error(`read-pool output exceeds declared byte bound: ${task.op}`);
          error.code = 'CTM_READ_POOL_OUTPUT_TOO_LARGE';
          S.failed += 1;
          postResponse({
            type: 'response', requestId: task.requestId, error: parseJson._serializeError(error), telemetry: scopedRow._telemetry(),
          });
          return;
        }
        S.completed += 1;
        postResponse({
          type: 'response', requestId: task.requestId, result, serializedBytes,
          telemetry: scopedRow._telemetry(serializedBytes),
        });
      }
    })
    .catch((err) => {
      // This used to be the second argument of the .then() above — a two-arg
      // .then(onFulfilled, onRejected). onRejected only catches rejection of the
      // promise the .then() was chained onto; it does NOT catch a throw from
      // onFulfilled itself (e.g. _assertTaskLive() tripping after _runOp already
      // resolved). That left the resulting rejection unhandled, and Node kills the
      // whole worker thread for an unhandledRejection — taking any queued/active
      // sibling request on this worker down with it. A trailing .catch() here
      // catches BOTH: a rejection from _runOp, and a throw from the onFulfilled
      // handler above.
      S.failed += 1;
      postResponse({
        type: 'response', requestId: task.requestId, error: parseJson._serializeError(err), telemetry: scopedRow._telemetry(),
      });
    })
    .finally(() => {
      // Mark the worker idle again after the op ends, success or error (the busy record
      // is what a fatal abort leaves behind; this clears it on the normal path).
      S._breadcrumbIdle();
      parseJson._completeReadonlyOp(task);
      S.active = null;
      parseJson._recycleReadonlyDbIfNeeded();
      _pump();
    });
}

function _enqueue(msg) {
  S.enqueued += 1;
  const coalesceKey = String(msg.coalesceKey || '');
  if (coalesceKey) {
    for (let i = S.queue.length - 1; i >= 0; i -= 1) {
      if (S.queue[i].coalesceKey !== coalesceKey) continue;
      const [superseded] = S.queue.splice(i, 1);
      superseded.cancelled = true;
      _postCancelledResponse(superseded, 'superseded');
    }
  }
  const task = {
    requestId: msg.requestId,
    op: msg.op,
    payload: S.decodeTransferPayload(msg),
    deadline: Math.max(0, Number(msg.deadline) || 0),
    priority: msg.priority === 'low' ? 'low' : 'high',
    requestClass: String(msg.requestClass || ''),
    coalesceKey,
    maxOutputBytes: Math.max(0, Number(msg.maxOutputBytes) || 0),
    cancelView: msg.cancelBuffer instanceof SharedArrayBuffer ? new Int32Array(msg.cancelBuffer) : null,
    cancelled: false,
  };
  const firstLow = S.queue.findIndex((item) => item.priority === 'low');
  if (task.priority === 'high' && firstLow >= 0) S.queue.splice(firstLow, 0, task);
  else S.queue.push(task);
  _pump();
}

function _postCancelledResponse(task, reason = '') {
  if (!task?.requestId) return;
  const expired = task.deadline > 0 && Date.now() >= task.deadline;
  const error = scopedRow._taskError(
    task,
    `Read-pool request ${reason || (expired ? 'expired' : 'cancelled')} before execution: ${task.op || 'unknown'}`,
    expired ? 'CTM_READ_POOL_REQUEST_EXPIRED' : 'CTM_READ_POOL_REQUEST_CANCELLED',
  );
  S.parentPort.postMessage({ type: 'response', requestId: task.requestId, error: parseJson._serializeError(error) });
}

function _cancel(requestId) {
  if (!requestId) return;
  const index = S.queue.findIndex((task) => task.requestId === requestId);
  if (index >= 0) {
    const [task] = S.queue.splice(index, 1);
    task.cancelled = true;
    _postCancelledResponse(task);
  } else if (S.active?.requestId === requestId) {
    S.active.cancelled = true;
  }
  scopedRow._postStatus();
}
function _reportWorkerFault(kind, err) {
  const activeRequestId = S.active?.requestId;
  const op = S.active?.op || 'unknown';
  const message = err && err.message ? err.message : String(err || 'unknown fault');
  if (activeRequestId && activeRequestId !== S._lastFaultRequestId) {
    S._lastFaultRequestId = activeRequestId;
    try {
      S.parentPort.postMessage({
        type: 'response', requestId: activeRequestId, error: parseJson._serializeError(err), telemetry: scopedRow._telemetry(),
      });
    } catch { /* expected: parentPort already torn down mid-fault — the client's own request timeout is the backstop for this backstop */ }
  }
  try {
    // eslint-disable-next-line no-console -- this worker has no logger handle; ctm.err
    // capture is what the production evidence was read from.
    console.error(`[read-pool-worker] fault kind=${kind} op=${op} msg=${message}`);
  } catch { /* expected: stderr unavailable during teardown — must never mask the re-throw below, which is the real signal */ }
  throw err;
}

function _close() {
  S.closing = true;
  S.queue.length = 0;
  if (S._roDb) {
    parseJson._closeReadonlyDb();
  }
  S.ready = false;
  try { S.parentPort.postMessage({ type: 'closed' }); } catch {}
  setImmediate(() => {
    try { S.parentPort.close(); } catch {}
  });
}

function _setReadonlyRecycleLimitsForTests({ enabled, maxAgeMs, maxOps } = {}) {
  if (typeof enabled === 'boolean') S._roConnRecycleEnabled = enabled;
  S._roConnMaxAgeMs = Math.max(1, Number(maxAgeMs) || 1);
  S._roConnMaxOps = Math.max(1, Number(maxOps) || 1);
}

function _resetReadonlyDbForTests() {
  parseJson._closeReadonlyDb();
  S._roRecycleRequested = false;
  S._roRecycleRequestIds.length = 0;
  S._roConnRecycleEnabled = S.readPoolEnvironment.CTM_READ_CONN_RECYCLE !== '0';
  S._roConnMaxAgeMs = Math.max(1, Number(
    S.readPoolEnvironment.CTM_READ_CONN_MAX_AGE_MS ?? S.readPoolEnvironment.CTM_RO_CONN_MAX_AGE_MS,
  ) || 900 * 1000);
  S._roConnMaxOps = Math.max(1, Number(S.readPoolEnvironment.CTM_RO_CONN_MAX_OPS) || 5000);
}
exports._pump = _pump;
exports._enqueue = _enqueue;
exports._postCancelledResponse = _postCancelledResponse;
exports._cancel = _cancel;
exports._reportWorkerFault = _reportWorkerFault;
exports._close = _close;
exports._setReadonlyRecycleLimitsForTests = _setReadonlyRecycleLimitsForTests;
exports._resetReadonlyDbForTests = _resetReadonlyDbForTests;
