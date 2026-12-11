'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { workerOptions } = require('@memda/shared/worker-heap-options');
// Run the archiver worker behind a process boundary by default, so a V8 fatal OOM
// kills only the host process. CTM_WORKER_PROCESS_HOST=0 restores the plain worker thread.
const { createProcessHostedWorker, workerProcessHostEnabled } = require('./process-hosted-worker');

const STORE_METHODS = new Set([
  'readRows', 'ctmSessionIds', 'listByState', 'rowsForUnit', 'importCursors', 'applyArchive',
  'countsByState', 'restampIdentity', 'replaceDigest', 'digestRows', 'digestSizes',
  'replaceDocWrites', 'docWriteScanSizes', 'listDocSnapshots',
]);

// The store methods THIS caller's store actually implements. The worker exposes exactly these (message
// field `storeMethods`), so a pass that needs a method the caller does not have — an older server, or a
// test's own store — sees it missing and skips that pass instead of failing the whole run.
function storeMethodsOf(store) {
  const names = new Set(Object.keys(store));
  for (const method of STORE_METHODS) if (typeof store[method] === 'function') names.add(method);
  return [...names].filter((method) => typeof store[method] === 'function');
}

// Runs one transcript-guard op ('archive' | 'digest' | 'restore') in workers/transcript-archive-worker.js.
// `store` (required) is the main-thread manifest store: the worker forwards its readRows /
// ctmSessionIds / applyArchive calls here, and server.js implements them through the db-owner op
// `transcriptManifestOp`. One worker per run, terminated when the run settles.
function runTranscriptGuard(op, input, options = {}) {
  return new Promise((resolve, reject) => {
    const store = options.store;
    if (!store) {
      reject(Object.assign(new Error('transcript guard store is required'), { code: 'transcript_guard_store_missing' }));
      return;
    }
    const workerPath = path.join(__dirname, '..', 'workers', 'transcript-archive-worker.js');
    // Keep workerOptions(...) as the source of the heap cap; the adapter is Worker-shaped, so
    // terminate() and the 'error'/'message' handlers below are unchanged.
    const workerOpts = workerOptions('transcriptArchive', {
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const worker = workerProcessHostEnabled()
      ? createProcessHostedWorker(workerPath, workerOpts)
      : new Worker(workerPath, workerOpts);
    const requestId = crypto.randomUUID();
    let settled = false;
    const timeout = setTimeout(() => {
      finish(Object.assign(new Error('Transcript guard worker timed out'), { code: 'transcript_guard_timeout' }));
    }, Math.max(1000, Number(options.timeoutMs || 10 * 60 * 1000)));
    if (typeof timeout.unref === 'function') timeout.unref();
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      worker.terminate().catch((terminateError) => {
        if (typeof options.report === 'function') options.report('transcript-guard:terminate', terminateError);
      });
      if (error) reject(error);
      else resolve(result);
    }
    worker.once('error', (error) => finish(error));
    worker.on('message', async (message) => {
      if (message?.requestId !== requestId) return;
      if (message.rpc) {
        const { rpcId, method, args } = message.rpc;
        try {
          if (!STORE_METHODS.has(method)) throw Object.assign(new Error(`unsupported store method ${method}`), { code: 'transcript_guard_store_method' });
          const result = await store[method](...(args || []));
          if (!settled) worker.postMessage({ rpcResult: { rpcId, ok: true, result } });
        } catch (error) {
          if (!settled) worker.postMessage({ rpcResult: { rpcId, ok: false, error: { message: error?.message || String(error), code: error?.code || '' } } });
        }
        return;
      }
      if (message.ok) finish(null, message.result);
      else finish(Object.assign(new Error(message.error?.message || 'Transcript guard failed'), message.error || {}));
    });
    worker.postMessage({ requestId, op, input: input || {}, storeMethods: storeMethodsOf(store) });
  });
}

module.exports = { runTranscriptGuard, storeMethodsOf, STORE_METHODS };
