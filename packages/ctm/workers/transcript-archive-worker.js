'use strict';

// Off-main-thread transcript archiver: archives do filesystem work and
// hash and compress multi-GB files, so they run here. The manifest table is written by exactly one writer, the
// db-owner worker: every store call below is forwarded to the parent (lib/transcript-archive-client.js),
// which executes it through the owner op `transcriptManifestOp`.

const { parentPort, workerData } = require('node:worker_threads');
const archiver = require('../lib/transcript-archiver');

// The test-only fatal-allocation gate. Armed ONLY by
// workerData.testOps (tests that spawn this module through lib/process-hosted-worker.js set it), so a
// production instance can never reach the fatal op below.
const testOps = (workerData || {}).testOps === true;

const pendingRpc = new Map();
let nextRpcId = 1;

function serializeError(error) {
  return { message: error?.message || String(error), code: error?.code || '' };
}

function rpc(requestId, method, args) {
  return new Promise((resolve, reject) => {
    const rpcId = nextRpcId++;
    pendingRpc.set(rpcId, { resolve, reject });
    parentPort.postMessage({ requestId, rpc: { rpcId, method, args } });
  });
}

function createStore(requestId, available) {
  const methods = {
    readRows: (paths) => rpc(requestId, 'readRows', [paths]),
    ctmSessionIds: (ids) => rpc(requestId, 'ctmSessionIds', [ids]),
    listByState: (query) => rpc(requestId, 'listByState', [query]),
    rowsForUnit: (unitId) => rpc(requestId, 'rowsForUnit', [unitId]),
    importCursors: (paths) => rpc(requestId, 'importCursors', [paths]),
    applyArchive: (change) => rpc(requestId, 'applyArchive', [change]),
    restampIdentity: (entries) => rpc(requestId, 'restampIdentity', [entries]),
    replaceDigest: (sourcePath, rows) => rpc(requestId, 'replaceDigest', [sourcePath, rows]),
    digestRows: (sessionId, turnIds) => rpc(requestId, 'digestRows', [sessionId, turnIds]),
    digestSizes: (paths) => rpc(requestId, 'digestSizes', [paths]),
    // The pass also reports doc SNAPSHOTS, so the proxy forwards every argument the owner op takes.
    // `snapshots` defaults to [] for a 3-argument caller (an older caller, or a test pass whose store is
    // this proxy); the owner op itself still reads a numeric 4th argument as the earlier `nowMs`.
    replaceDocWrites: (sourcePath, sourceSize, rows, snapshots = []) => rpc(requestId, 'replaceDocWrites', [sourcePath, sourceSize, rows, snapshots]),
    docWriteScanSizes: (paths) => rpc(requestId, 'docWriteScanSizes', [paths]),
    listDocSnapshots: (opts) => rpc(requestId, 'listDocSnapshots', [opts]),
  };
  // The caller tells us which of these its own store implements (lib/transcript-archive-client.js
  // #storeMethodsOf). Exposing ONLY those is what lets a pass detect "this store predates me" and skip
  // itself, instead of the call failing at the parent with `store.x is not a function`. A message with
  // no list (an in-process caller, an older parent) keeps every method.
  if (!Array.isArray(available)) return methods;
  const allowed = new Set(available.map(String));
  return Object.fromEntries(Object.entries(methods).filter(([name]) => allowed.has(name)));
}

async function runOp(message) {
  const input = message.input || {};
  const opts = { ...input, store: createStore(message.requestId, message.storeMethods) };
  switch (message.op) {
    case 'archive': return archiver.runArchiveCycle(opts); // Archive, recover, scrub
    case 'digest': return archiver.runDigestCycle(opts); // Digest idle files whose size changed, no compression
    case 'restore': return archiver.restoreUnit(input, opts); // Archived/trashed members back as plain files
    default:
      throw Object.assign(new Error('Unsupported transcript guard operation'), { code: 'transcript_guard_op_invalid' });
  }
}

parentPort.on('message', async (message) => {
  // The FATAL-SHAPE allocation measured as process-killing inside a
  // capped worker thread. Armed ONLY by workerData.testOps (test-only), so a production instance can
  // never reach it. V8's fatal OOM handler aborts the WHOLE process here -- no handler runs.
  if (message && message.type === '__fatalAllocForTest') {
    if (!testOps) return;
    new Array(300_000_000).fill(0);
    parentPort.postMessage({ type: 'fatal-alloc-survived' });
    return;
  }
  if (message && message.rpcResult) {
    const pending = pendingRpc.get(message.rpcResult.rpcId);
    if (!pending) return;
    pendingRpc.delete(message.rpcResult.rpcId);
    if (message.rpcResult.ok) pending.resolve(message.rpcResult.result);
    else pending.reject(Object.assign(new Error(message.rpcResult.error?.message || 'store call failed'), message.rpcResult.error || {}));
    return;
  }
  const requestId = message?.requestId;
  try {
    const result = await runOp(message);
    parentPort.postMessage({ requestId, ok: true, result });
  } catch (error) {
    parentPort.postMessage({ requestId, ok: false, error: serializeError(error) });
  }
});
