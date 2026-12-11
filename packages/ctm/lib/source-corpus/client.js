'use strict';

// The main-thread client. Family
// resolution (a db read) runs here; only the file list, the draft, the budget and the
// owner-turn flag + root session id cross into a worker_threads Worker (lib/transcript-archive-client.js
// is the pattern), so the file scan never blocks the server's event loop. One worker per call,
// terminated when it settles.

const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');

const { resolveFamily } = require('./family');
const { workerOptions } = require('@memda/shared/worker-heap-options');

const WORKER_TIMEOUT_MS = 5 * 60 * 1000;

function workerPath() {
  return path.join(__dirname, '..', '..', 'workers', 'source-corpus-worker.js');
}

// One worker per scan; terminated the moment the run settles (success, error, or timeout).
function runWorker(payload) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath(), workerOptions('sourceCorpus', { resourceLimits: { maxOldGenerationSizeMb: 512 } }));
    const requestId = crypto.randomUUID();
    let settled = false;
    const timer = setTimeout(() => finish(Object.assign(new Error('source corpus worker timed out'), { code: 'source_corpus_timeout' })), WORKER_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => { /* expected: the worker may already be gone */ });
      if (error) reject(error);
      else resolve(result);
    }
    worker.once('error', (error) => finish(error));
    worker.on('message', (message) => {
      if (!message || message.requestId !== requestId) return;
      if (message.ok) finish(null, message.result);
      else finish(Object.assign(new Error(message.error?.message || 'source corpus scan failed'), message.error || {}));
    });
    worker.postMessage({
      requestId,
      files: payload.files || [],
      draft: payload.draft,
      budgetChars: payload.budgetChars,
      deadlineMs: payload.deadlineMs,
      // The owner-turn pool rides beside the draft; both default to off/empty so a caller that
      // never sets them gets exactly the earlier worker message.
      ownerTurns: payload.ownerTurns === true,
      rootCtmSessionId: payload.rootCtmSessionId,
      // The verbatim-proof string, passed through only when it is a real string.
      ownerVerifyText: typeof payload.ownerVerifyText === 'string' ? payload.ownerVerifyText : undefined,
    });
  });
}

// The worker result plus the members whose transcripts are not on this machine.
async function buildSourceCorpus({ db, ctmSessionId, draft, budgetChars, deadlineMs, ownerTurns, rootCtmSessionId, ownerVerifyText, deps = {} }) {
  const family = await (deps.resolveFamily || resolveFamily)(db, ctmSessionId, deps);
  const scanned = await scanFamily(family, { draft, budgetChars, deadlineMs, scan: deps.scan, ownerTurns, rootCtmSessionId, ownerVerifyText });
  return { ...scanned, remote: family.remote, members: family.members };
}

async function scanFamily(family, { draft, budgetChars, deadlineMs, scan, ownerTurns, rootCtmSessionId, ownerVerifyText } = {}) {
  if (scan) return scan({ files: family.files, draft, budgetChars, deadlineMs, ownerTurns: ownerTurns === true, rootCtmSessionId, ownerVerifyText });
  return runWorker({ files: family.files, draft, budgetChars, deadlineMs, ownerTurns, rootCtmSessionId, ownerVerifyText });
}

module.exports = { buildSourceCorpus, scanFamily, runWorker };
