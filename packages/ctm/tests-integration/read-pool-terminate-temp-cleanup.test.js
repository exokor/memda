'use strict';

// Temp-file cleanup after a terminated op.
//
// The strand this pins: the read pool stops an overrunning op with `worker.terminate()`, which kills the
// thread AFTER its synchronous cache write and BEFORE its rename. Threads share process.pid, so the
// surviving temp (`<frame>.bin.tmp-<pid>-<threadId>-<hex>`) is invisible to any dead-pid sweep, and the
// pool's pruners only ever look at `*.bin`. Nothing in the process would ever reclaim it -- the 63 GB
// incident.
//
// Here a real Worker (tests/fixtures/read-pool-temp-hold-worker.js) writes such a temp and blocks, and
// the REAL ReadPoolWorkerHandle is then asked to stop it through close(1) -- the pool's own kill path
// (retireIfGhostOverdue -> close(1) -> worker.terminate()). Afterwards no temp belonging to that thread
// may remain.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPoolWorkerClass } = require('../lib/read-pool-worker-handle');
const { CACHE_TEMP_RE } = require('../lib/transcript-source');
const { waitFor } = require('../../../tools/wait-for');

const FIXTURE_PATH = path.resolve(__dirname, '../tests/fixtures/read-pool-temp-hold-worker.js');
// The pool's real class; only `workerPath`/`index`/`logger` are read by the paths exercised here
// (start + exit + close), so the rest of the pool wiring stays out of this test.
const _PoolWorker = createPoolWorkerClass({});

function listCacheTemps(cacheRoot) {
  const found = [];
  for (const key of fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot) : []) {
    const dir = path.join(cacheRoot, key);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      if (CACHE_TEMP_RE.test(name)) found.push(path.join(dir, name));
    }
  }
  return found;
}

/** Resolves on the fixture's first message of `type`; the fixture only ever sends it once. */
function onceMessage(worker, type) {
  return new Promise((resolve) => {
    worker.on('message', function onMessage(msg) {
      if (!msg || msg.type !== type) return;
      worker.off('message', onMessage);
      resolve(msg);
    });
  });
}

test('a thread terminated mid-publish leaves no cache temp behind', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-temp-cleanup-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  const handle = new _PoolWorker({ workerPath: FIXTURE_PATH, index: 0, logger: { warn() {}, info() {} } });
  try {
    await handle.start();
    const wrote = onceMessage(handle.worker, 'wrote');
    handle.worker.postMessage({ type: 'write-and-hold', key: 'ac1d' });
    const message = await wrote;

    // The strand exists before the kill: a real temp, named for this pid AND this thread.
    const match = CACHE_TEMP_RE.exec(path.basename(message.tmp));
    assert.ok(match, `fixture temp name carries pid+threadId: ${message.tmp}`);
    assert.equal(Number(match[1]), process.pid);
    assert.equal(Number(match[2]), message.threadId);
    assert.ok(fs.existsSync(message.tmp), 'fixture temp is on disk before the termination');

    // close(1) is the pool's own terminate path: the 1 ms timeout fires worker.terminate().
    await handle.close(1);

    // The reclaim is fire-and-forget off the exit listener (it must never stall the main loop), so the
    // awaited truth is the file going away. The default hang guard bounds it; a failure names itself.
    await waitFor(() => !fs.existsSync(message.tmp), {
      label: `cache temp reclaimed for thread ${message.threadId}`, intervalMs: 25,
    });
    assert.deepEqual(listCacheTemps(path.join(dataDir, 'transcript-archive-cache')), [],
      `no decode temp may survive the death of thread ${message.threadId}`);
    assert.equal(handle.worker, null, 'the handle is torn down');
  } finally {
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    await handle.close(1).catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
