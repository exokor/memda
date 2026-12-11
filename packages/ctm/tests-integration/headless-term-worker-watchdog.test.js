'use strict';

// Worker half: workers/headless-term-worker.js now starts the same
// lib/host-self-truth-watchdog.js the session-host pool process uses (see
// tests-integration/session-host-stall-watchdog.test.js for that side). This
// spawns the REAL worker file as a Worker thread (same as server.js:8528 does)
// and proves:
//   1. wiring the watchdog does not break the worker's normal message handling
//      (get-status -> headless-status still round-trips).
//   2. under NORMAL operation (no stall) it never writes a stall file or touches
//      ~/.memda/logs/ctm-main-stalls.jsonl.
//
// A genuine >=500ms wedge of this worker's event loop could not be forced from
// outside without either (a) adding a new message type purely for test
// injection, or (b) tampering with the production HOST_WATCHDOG_THRESHOLD_MS --
// both against this task's constraints. headless-term-
// service's term.write() is chunked/async by design specifically so it does NOT
// block the loop for large input, so a big 'feed' payload does not reliably
// reproduce a stall either. This file asserts the
// no-stall-under-normal-load invariant instead of a fabricated stall.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const { hostStallFilePath } = require('../lib/host-registry');
const { getDataDir } = require('../lib/data-dir');
const { hangGuardMsFor } = require('../../../tools/wait-for');

// The deadline is the file's hang guard; a dead worker (its terminal 'error' /
// 'exit' events) fails the wait immediately instead.
function waitFor(worker, type, timeoutMs = hangGuardMsFor()) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(t);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    const t = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout waiting for ${type}`));
    }, timeoutMs);
    const onMessage = (msg) => {
      if (msg && msg.type === type) {
        cleanup();
        resolve(msg);
      }
    };
    const onError = (err) => {
      cleanup();
      reject(new Error(`worker errored while waiting for ${type}: ${err && err.message}`));
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`worker exited (${code}) while waiting for ${type}`));
    };
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
  });
}

let dataDir;
let prevDataDir;

test.before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-headless-worker-watchdog-'));
  prevDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
});

test.after(() => {
  if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = prevDataDir;
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

const STALL_LOG_PATH = path.join(os.homedir(), '.memda', 'logs', 'ctm-main-stalls.jsonl');

function stallLogLineCount() {
  try { return fs.readFileSync(STALL_LOG_PATH, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; }
}

test('headless-term-worker.js still answers get-status with its nested watchdog wired', async () => {
  // The stall log is SHARED host state (primary writes it too): compare against a snapshot
  // taken before this worker starts, never assert the whole file is free of a role.
  const stallLogLinesBefore = stallLogLineCount();
  const worker = new Worker(path.join(__dirname, '..', 'workers', 'headless-term-worker.js'), {
    // The worker computes its own hostId from ITS OWN process.pid (worker threads
    // share process.pid with their parent), so we can predict the stall file path
    // it would use without any extra message.
    env: { ...process.env, CTM_DATA_DIR: dataDir },
  });
  try {
    worker.postMessage({ type: 'get-status', requestId: 'r1' });
    const status = await waitFor(worker, 'headless-status');
    assert.equal(status.type, 'headless-status');
    assert.equal(status.requestId, 'r1');
    assert.ok(status.stats && typeof status.stats === 'object');

    worker.postMessage({ type: 'get-status', requestId: 'r2' });
    const status2 = await waitFor(worker, 'headless-status');
    assert.equal(status2.requestId, 'r2');

    // No stall under normal load: the stall file this worker's watchdog would
    // write (role: 'headless-worker', hostId: `headless-worker-${pid}`) must not
    // exist, and the shared ctm-main-stalls.jsonl record log must not have grown
    // an entry for this pid. Worker threads share process.pid with their parent
    // process (they are OS threads, not separate processes), so the hostId the
    // nested watchdog computed is predictable from THIS process's own pid.
    const stallPath = hostStallFilePath(getDataDir(), `headless-worker-${process.pid}`);
    assert.equal(fs.existsSync(stallPath), false, 'no stall file should exist without a real stall');

    if (fs.existsSync(STALL_LOG_PATH)) {
      const lines = fs.readFileSync(STALL_LOG_PATH, 'utf8').split('\n').filter(Boolean).slice(stallLogLinesBefore);
      const forThisWorker = lines
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((rec) => rec && rec.role === 'headless-worker' && Number(rec.pid) === process.pid);
      assert.equal(forThisWorker.length, 0, 'no stall record should be logged without a real stall');
    }
  } finally {
    await worker.terminate();
  }
});
