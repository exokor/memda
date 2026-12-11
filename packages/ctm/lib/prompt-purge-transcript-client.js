'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { workerOptions } = require('@memda/shared/worker-heap-options');

// No uncapped isolates in the read/import path. This worker previously spawned with no
// resourceLimits at all (Node's implicit ~4GB old-gen default). It only does small
// purge/verify file edits, so a modest cap is plenty; env override preserved for tuning.
function _purgeWorkerResourceLimits(options = {}) {
  return {
    maxOldGenerationSizeMb: Math.max(32, Number(options.maxOldGenerationSizeMb ?? process.env.CTM_PURGE_WORKER_OLD_MB) || 128),
  };
}

function runTranscriptPurgeWorker(op, items, options = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '..', 'workers', 'prompt-purge-transcript-worker.js'), workerOptions('promptPurge', {
      resourceLimits: _purgeWorkerResourceLimits(options),
    }));
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => {
      worker.terminate().catch(() => {});
      reject(Object.assign(new Error('Transcript purge worker timed out'), { code: 'transcript_purge_timeout' }));
    }, Math.max(1000, Number(options.timeoutMs || 120000)));
    if (typeof timeout.unref === 'function') timeout.unref();
    const finish = () => {
      clearTimeout(timeout);
      worker.terminate().catch(() => {});
    };
    worker.once('error', (error) => { finish(); reject(error); });
    worker.on('message', (message) => {
      if (message?.requestId !== requestId) return;
      finish();
      if (message.ok) resolve(message.results || []);
      else reject(Object.assign(new Error(message.error?.message || 'Transcript purge failed'), message.error || {}));
    });
    worker.postMessage({ requestId, op, items });
  });
}

function createTranscriptPurgeAdapter() {
  const shape = ({ closure, transcriptSources }) => (transcriptSources || []).map((source) => ({
    filePath: source.jsonlPath,
    sourceMessageIds: Array.isArray(source.sourceMessageIds)
      ? source.sourceMessageIds
      : (closure.sourceMessageIds || []),
  }));
  return {
    async purge(input) {
      const results = await runTranscriptPurgeWorker('purge', shape(input));
      return { verified: true, files: results.length };
    },
    async verify(input) {
      const results = await runTranscriptPurgeWorker('verify', shape(input));
      return { absent: results.every((result) => result.absent), files: results.length };
    },
  };
}

module.exports = { createTranscriptPurgeAdapter, runTranscriptPurgeWorker, _purgeWorkerResourceLimitsForTests: _purgeWorkerResourceLimits };
