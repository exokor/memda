'use strict';

// A worker that dies from a memory-limit error twice on the SAME op signature (op name
// + coarse args identity) must be quarantined — the third call for that signature fails fast
// with a typed error and never reaches worker selection/dispatch, instead of being retried into
// a third worker. A different signature is unaffected.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { waitFor } = require('../../../tools/wait-for');

// After a worker thread throws, the client's 'error' handler fires (rejecting the in-flight
// request) slightly BEFORE the subsequent 'exit' handler resets worker/ready — a fresh request
// issued in that narrow window can be handed to the already-dying worker instead of a
// freshly-spawned one. Not something this test is about; wait for the 'exit' handler's reset
// (lib/read-pool-worker-handle.js:359-364) between deaths. The wait is a hang guard.
async function _waitForWorkerReset(pool) {
  await waitFor(() => {
    const worker = pool._workers[0];
    return !worker.ready && worker.worker === null;
  }, { intervalMs: 10, label: 'read-pool worker reset after memory-limit death' });
}

function _makeOomWorker(tmpDir, counterPath) {
  const workerPath = path.join(tmpDir, 'oom-worker.js');
  fs.writeFileSync(workerPath, `
    'use strict';
    const fs = require('node:fs');
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready' });
    parentPort.on('message', (msg) => {
      if (!msg || msg.type !== 'request') return;
      // Record dispatch BEFORE throwing, so the test can prove whether a call ever reached
      // this worker at all (a quarantined call must never increment this counter).
      const n = fs.existsSync(${JSON.stringify(counterPath)}) ? Number(fs.readFileSync(${JSON.stringify(counterPath)}, 'utf8')) : 0;
      fs.writeFileSync(${JSON.stringify(counterPath)}, String(n + 1));
      throw new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
    });
  `);
  return workerPath;
}

test('op signature quarantine: 2 memory-limit deaths on one signature quarantines it; a 3rd call fails fast without dispatching', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oom-quarantine-'));
  const counterPath = path.join(tmpDir, 'dispatch-count.txt');
  const workerPath = _makeOomWorker(tmpDir, counterPath);
  const errorLines = [];
  const pool = createReadPoolClient({
    size: 1,
    workerPath,
    logger: { error: (...args) => errorLines.push(args.join(' ')), warn: () => {}, log: () => {} },
  });
  try {
    const payload = { sessionId: 'sess-quarantine-target' };

    // Death #1
    await assert.rejects(() => pool.request('getSessionMessagesArray', payload));
    await _waitForWorkerReset(pool);
    // Death #2 — crosses the threshold (default 2) and should quarantine the signature.
    await assert.rejects(() => pool.request('getSessionMessagesArray', payload));
    await _waitForWorkerReset(pool);

    const dispatchCountAfterTwoDeaths = Number(fs.readFileSync(counterPath, 'utf8'));
    assert.equal(dispatchCountAfterTwoDeaths, 2);

    // 3rd call, SAME signature: must fail fast with the quarantine error and must NOT dispatch
    // (the fake worker's request handler — and its counter increment — never runs again).
    await assert.rejects(
      () => pool.request('getSessionMessagesArray', payload),
      (err) => {
        assert.equal(err.code, 'CTM_READ_POOL_OP_QUARANTINED');
        return true;
      },
    );
    const dispatchCountAfterQuarantinedCall = Number(fs.readFileSync(counterPath, 'utf8'));
    assert.equal(dispatchCountAfterQuarantinedCall, dispatchCountAfterTwoDeaths,
      'a quarantined call must not reach the worker');

    assert.ok(errorLines.some((line) => line.includes('quarantined') && line.includes('memory-limit')),
      'expected a loud quarantine log line');

    // A DIFFERENT signature must still dispatch normally (it isn't quarantined).
    await assert.rejects(() => pool.request('getSessionMessagesArray', { sessionId: 'sess-other' }));
    // Let the dead worker's 'exit' reset land so close() does not post to a dying worker.
    await _waitForWorkerReset(pool);
    const dispatchCountAfterOtherSignature = Number(fs.readFileSync(counterPath, 'utf8'));
    assert.equal(dispatchCountAfterOtherSignature, dispatchCountAfterTwoDeaths + 1,
      'a different signature must still be dispatched to a worker');
  } finally {
    await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('op signature quarantine: disabled via CTM_READPOOL_OP_QUARANTINE=0 never blocks dispatch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oom-quarantine-off-'));
  const counterPath = path.join(tmpDir, 'dispatch-count.txt');
  const workerPath = _makeOomWorker(tmpDir, counterPath);
  const prev = process.env.CTM_READPOOL_OP_QUARANTINE;
  process.env.CTM_READPOOL_OP_QUARANTINE = '0';
  const pool = createReadPoolClient({
    size: 1,
    workerPath,
    logger: { error: () => {}, warn: () => {}, log: () => {} },
  });
  try {
    const payload = { sessionId: 'sess-disabled-quarantine' };
    await assert.rejects(() => pool.request('getSessionMessagesArray', payload));
    await _waitForWorkerReset(pool);
    await assert.rejects(() => pool.request('getSessionMessagesArray', payload));
    await _waitForWorkerReset(pool);
    // Would have quarantined with the flag on; with it off, the 3rd call must still dispatch
    // (and die again with the ordinary worker-exit error, not CTM_READ_POOL_OP_QUARANTINED).
    await assert.rejects(
      () => pool.request('getSessionMessagesArray', payload),
      (err) => {
        assert.notEqual(err.code, 'CTM_READ_POOL_OP_QUARANTINED');
        return true;
      },
    );
    assert.equal(Number(fs.readFileSync(counterPath, 'utf8')), 3);
    await _waitForWorkerReset(pool);
  } finally {
    if (prev === undefined) delete process.env.CTM_READPOOL_OP_QUARANTINE;
    else process.env.CTM_READPOOL_OP_QUARANTINE = prev;
    await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
