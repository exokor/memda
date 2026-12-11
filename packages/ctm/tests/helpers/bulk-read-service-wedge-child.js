'use strict';

// Test-only first generation: acknowledge dispatch, but NEVER answer a read.
// A real client's terminate() therefore settles it only through native exit.
// No SIGTERM handler, timer or stop/resume race is involved.
function runWedgeChild() {
  if (typeof process.send !== 'function') throw new Error('bulk wedge fixture requires IPC');
  process.on('message', (message) => {
    if (message?.type !== 'request') return;
    process.send({ type: 'wedge-request-received', requestId: message.requestId, op: message.op });
  });
  const memory = process.memoryUsage();
  process.send({
    type: 'ready',
    processMemory: {
      rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal,
      external: memory.external, arrayBuffers: memory.arrayBuffers,
    },
    workerTelemetry: null,
    workerStatus: null,
  });
}

if (require.main === module) runWedgeChild();
