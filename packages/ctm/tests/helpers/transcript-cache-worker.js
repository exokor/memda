'use strict';

// A separate module isolate owns the actual second cache population/prune in the lease regression.
const { parentPort, workerData } = require('node:worker_threads');
const source = require('../../lib/transcript-source');

(async () => {
  try {
    const bytes = await source.readTranscriptRange(workerData.logical, 0, 16, workerData.opts);
    parentPort.postMessage({ done: true, bytes: [...bytes] });
  } catch (err) {
    parentPort.postMessage({ error: { message: err.message, code: err.code } });
  } finally {
    parentPort.close();
  }
})();
