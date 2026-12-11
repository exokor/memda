'use strict';

// The ctm-db-worker client must classify a memory-limit-shaped worker death (the exact
// "reaching memory limit" message Node emits when resourceLimits trips) and report it via
// onOomDeath — exactly once per physical death, even though both 'error' and 'exit' fire for the
// same crash — so lib/db-owner-oom-backoff.js can halve batch sizes after 2 consecutive deaths.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const { waitFor } = require('../../../tools/wait-for');

function _makeOomWorker(dir) {
  const workerPath = path.join(dir, 'oom-worker.js');
  fs.writeFileSync(workerPath, `
    'use strict';
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready' });
    parentPort.on('message', (msg) => {
      if (!msg || msg.type !== 'request') return;
      throw new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
    });
  `);
  return workerPath;
}

function _makePlainCrashWorker(dir) {
  const workerPath = path.join(dir, 'plain-crash-worker.js');
  fs.writeFileSync(workerPath, `
    'use strict';
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready' });
    parentPort.on('message', (msg) => {
      if (!msg || msg.type !== 'request') return;
      throw new Error('some unrelated native crash');
    });
  `);
  return workerPath;
}

test('a memory-limit worker death fires onOomDeath exactly once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-owner-oom-'));
  const workerPath = _makeOomWorker(dir);
  const oomDeaths = [];
  let worker = null;
  try {
    worker = createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'task-manager.db'),
      workerPath,
      logger: { error: () => {}, warn: () => {}, log: () => {} },
      onOomDeath: (err) => oomDeaths.push(err && err.message),
    });
    await assert.rejects(() => worker.request('ping', {}));
    // Causal barrier: the 'exit' handler (which fires after 'error') clears _worker. Once it
    // has run, confirm it did NOT count a second time for the same physical death.
    await waitFor(() => worker._worker === null, { label: 'worker exit handler ran' });
    assert.equal(oomDeaths.length, 1, `expected exactly one onOomDeath call, got: ${JSON.stringify(oomDeaths)}`);
    assert.match(oomDeaths[0], /reaching memory limit/);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unrelated worker crash never fires onOomDeath', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-owner-nonoom-'));
  const workerPath = _makePlainCrashWorker(dir);
  const oomDeaths = [];
  let worker = null;
  try {
    worker = createDbOwnerWorkerClient({
      dbPath: path.join(dir, 'task-manager.db'),
      workerPath,
      logger: { error: () => {}, warn: () => {}, log: () => {} },
      onOomDeath: (err) => oomDeaths.push(err && err.message),
    });
    await assert.rejects(() => worker.request('ping', {}));
    await waitFor(() => worker._worker === null, { label: 'worker exit handler ran' });
    assert.equal(oomDeaths.length, 0, 'a non-memory-limit crash must not be classified as OOM');
  } finally {
    try { if (worker) await worker.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
