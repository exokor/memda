'use strict';

// The child
// side of lib/process-hosted-worker.js. It owns the REAL worker_threads Worker, so a V8 fatal OOM
// inside the capped worker kills ONLY this host process, never CTM. It relays messages both ways,
// reports the inner worker's real V8 heap cap so the parent's spawn line can name it, and exits with
// the inner worker's exit code. A parent IPC disconnect terminates the inner worker and exits, so no
// host process outlives the parent that forked it.

const { Worker } = require('node:worker_threads');

let worker = null;
let closing = false;

function send(message) {
  if (process.connected) process.send(message);
}

function serializeError(error) {
  return {
    message: error?.message || String(error),
    name: error?.name || 'Error',
    code: error?.code || '',
    stack: typeof error?.stack === 'string' ? error.stack : '',
  };
}

function closeWorker() {
  if (closing) return;
  closing = true;
  try {
    worker?.terminate().finally(() => process.exit(0));
  } catch {
    // expected: a worker that is already gone needs no termination; the host exits regardless
    process.exit(0);
  }
  // A wedged native read must not keep the host alive past its parent.
  const timer = setTimeout(() => process.exit(0), 250);
  timer.unref?.();
}

function startWorker(init) {
  worker = new Worker(init.workerPath, {
    ...(init.workerData !== undefined ? { workerData: init.workerData } : {}),
    ...(init.resourceLimits !== undefined ? { resourceLimits: init.resourceLimits } : {}),
    ...(init.name ? { name: init.name } : {}),
  });
  // Report the inner worker's REAL V8 heap cap, so the parent's spawn line names the
  // limit the process boundary actually imposed rather than the configured resourceLimits.
  // getHeapStatistics() throws "Worker instance not running" before the thread starts, so it runs
  // once the worker is online.
  worker.on('online', () => {
    send({ __procHost: 'online' });
    worker.getHeapStatistics().then((stats) => {
      send({
        __procHost: 'spawned',
        heapSizeLimitMb: Number(stats?.heap_size_limit) / (1024 * 1024),
        threadId: worker.threadId,
      });
    }).catch(() => {
      // REPORT: heap-stat telemetry is optional; the spawn still happened and is still accounted for.
      send({ __procHost: 'spawned', heapSizeLimitMb: null, threadId: worker.threadId });
    });
  });
  worker.on('message', (message) => send({ __procHost: 'message', message }));
  worker.on('error', (error) => send({ __procHost: 'error', error: serializeError(error) }));
  worker.on('exit', (code) => {
    // A client-requested terminate() is not the inner worker's exit code: report 0, so the parent's
    // terminate() promise resolves 0 instead of racing to a code the caller never asked for.
    send({ __procHost: 'exit', code: closing ? 0 : code });
    process.exit(closing ? 0 : (code || 0));
  });
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === '__init' && !worker) { startWorker(message); return; }
  if (!worker) return;
  if (message.__procHost === 'post') { worker.postMessage(message.message); return; }
  if (message.__procHost === 'terminate') closeWorker();
});

// The parent closed the IPC channel (or died): never leave an orphan host behind.
process.once('disconnect', closeWorker);
process.once('SIGTERM', closeWorker);
process.once('SIGINT', closeWorker);
