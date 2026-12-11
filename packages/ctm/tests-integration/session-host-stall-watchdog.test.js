'use strict';

// Spawns the REAL
// watchdog worker with a synthetic SharedArrayBuffer, stamps an op into slots 2-3,
// and verifies it writes a stall file naming that op while the main-thread heartbeat
// is frozen, then unlinks it (and logs a jsonl record) once the heartbeat resumes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { waitFor } = require('../../../tools/wait-for');

// Resolves on the worker's `type` message. No deadline of its own: it ends early only on
// the worker's terminal events (error, exit); the per-test hang guard bounds the rest.
function waitForMessage(worker, type) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    const onMessage = (msg) => {
      if (msg && msg.type === type) { cleanup(); resolve(msg); }
    };
    const onError = (error) => { cleanup(); reject(error); };
    const onExit = (code) => { cleanup(); reject(new Error(`watchdog worker exited (code ${code}) before ${type}`)); };
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
  });
}

test('watchdog worker writes a stall file naming the stamped op, then unlinks it on recovery', async () => {
  const shared = new SharedArrayBuffer(32);
  const heartbeat = new BigInt64Array(shared);
  const startedAt = Date.now();
  Atomics.store(heartbeat, 0, BigInt(startedAt));
  // Large negative cpuMs baseline (matches tests-integration/watchdog-worker.test.js)
  // so cpuFrac stays well above the likely-suspended threshold for the whole test.
  Atomics.store(heartbeat, 1, BigInt(-1_000_000));

  const opTable = ['none', 'feed', 'serialize'];
  const opCode = BigInt(opTable.indexOf('serialize'));
  const sid32 = BigInt(parseInt('deadbeef', 16));
  Atomics.store(heartbeat, 2, BigInt(startedAt));
  Atomics.store(heartbeat, 3, (sid32 << 32n) | opCode);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-stall-'));
  const logPath = path.join(dir, 'stalls.jsonl');
  const stallFilePath = path.join(dir, 'pool-99999-stall.json');

  const worker = new Worker(path.join(__dirname, '..', 'workers', 'watchdog-worker.js'), {
    workerData: {
      shared,
      pid: 99999,
      role: 'session-host',
      intervalMs: 25,
      thresholdMs: 200,
      recordMs: 100,
      logPath,
      stallFilePath,
      opTable,
    },
  });

  try {
    await waitForMessage(worker, 'stall-start');

    // While the heartbeat stays frozen the stall file appears, and names
    // the stamped op + sessionId8, with a positive durationMs. The worker writes it via tmp +
    // renameSync (workers/watchdog-worker.js:75-77), so an existing file is always complete.
    await waitFor(() => fs.existsSync(stallFilePath), { label: 'stall file written' });
    const payload = JSON.parse(fs.readFileSync(stallFilePath, 'utf8'));
    assert.equal(payload.op, 'serialize');
    assert.equal(payload.sessionId8, 'deadbeef');
    assert.equal(payload.role, 'session-host');
    assert.equal(payload.pid, 99999);
    assert.ok(payload.durationMs > 0);

    // The resume case: resume the heartbeat -- the worker reports stall-end and unlinks the file,
    // and a jsonl record with role 'session-host' is appended.
    //
    // The resume must KEEP the heartbeat fresh, the way a real main thread does. One
    // store is not a recovery: the worker's next tick recomputes `gap` from the frozen
    // slot, so ~thresholdMs (200 ms here) later it opens a SECOND stall and re-writes the
    // stall file, leaving the unlink observable only inside that ~200 ms window. A host
    // under load (many files running in parallel) can miss the window entirely and see the
    // file present again (`last=false`).
    Atomics.store(heartbeat, 0, BigInt(Date.now()));
    Atomics.store(heartbeat, 1, BigInt(-1_000_000));
    const heartbeatRefresh = setInterval(() => { Atomics.store(heartbeat, 0, BigInt(Date.now())); }, 20);
    try {
      await waitForMessage(worker, 'stall-end');
      await waitFor(() => !fs.existsSync(stallFilePath), { label: 'stall file unlinked on recovery' });
    } finally {
      clearInterval(heartbeatRefresh);
    }

    // The log is a plain appendFileSync (workers/watchdog-worker.js:99), not tmp+rename, so the
    // last line may be half-appended when read: tolerate a SyntaxError only, rethrow the rest.
    await waitFor(() => {
      if (!fs.existsSync(logPath)) return false;
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
      return lines.some((line) => {
        try {
          return JSON.parse(line).role === 'session-host';
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          return false; /* expected: torn read mid-write; next tick re-reads */
        }
      });
    }, { label: 'session-host stall record logged' });
  } finally {
    await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Final-review fix: the watchdog's stall file lives in the SAME registry dir
// as the host records and also ends in `.json`. listHostRecords() parsed every
// `*.json` there and UNLINKED any file without a `hostId` as "torn garbage" --
// so the very stall evidence the reader needs was deleted by the next registry
// listing, while the host was still stalled.
test('listHostRecords skips (and never deletes) a live host stall file', async () => {
  const { listHostRecords, writeHostRecord, hostStallFilePath, ensureHostRegistryDir } = require('../lib/host-registry');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stall-listing-'));
  try {
    await ensureHostRegistryDir(dataDir);
    await writeHostRecord(dataDir, {
      hostId: 'pool-9001', kind: 'pool', pid: 9001, socketPath: '/tmp/x.sock', sessionIds: ['s1'],
    });
    const stallFile = hostStallFilePath(dataDir, 'pool-9001');
    // Exactly the bugged shape: no `hostId` field.
    fs.writeFileSync(stallFile, JSON.stringify({ op: 'serialize', sessionId8: 'abcd1234', durationMs: 45000 }));

    const records = await listHostRecords(dataDir);

    assert.equal(records.length, 1, 'only the real host record is listed');
    assert.equal(records[0].hostId, 'pool-9001');
    assert.ok(fs.existsSync(stallFile), 'the stall file must survive a registry listing');
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});
