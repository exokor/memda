'use strict';

// @test-inputs: ../lib/peer-traffic-accounting.js
//
// Relay-traffic accounting — a WORKER THREAD's notes reach the main-thread ledger.
//
// The box replica runs in a `worker_threads` Worker, whose own module registry gets a SECOND ledger
// the main-thread process never reads (the probe showed the worker saw 18.5 GB while
// the main-thread total was 1000 bytes). These tests spawn a REAL Worker and prove the note crosses the
// thread boundary over `BroadcastChannel('ctm:peer-traffic')`, while the worker writes no file of its
// own. Tier: integration (a thread is spawned). Every peer id, stream and path below is SYNTHETIC.
//
// The data dir is a private temp directory (`CTM_DATA_DIR`), restored in `finally`; nothing here
// touches the real data dir, and no timer is armed (the flush interval is 60 s and the process is
// short-lived).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

// The ONE poll helper (its default deadline is this file's hang guard -- a hang guard, not a verdict,
// per the repo timing rule: a note that never crosses must fail as a hang, never on a load-sensitive
// stopwatch; a shorter literal deadline is forbidden here).
const { waitFor } = require('../../../tools/wait-for');

const accounting = require('../lib/peer-traffic-accounting');

const MODULE_PATH = require.resolve('../lib/peer-traffic-accounting');
const LEDGER_FILE = 'peer-traffic-ledger.json';

// The worker's whole script: note a relay byte count, an un-named note, and one malformed note, then
// report what ITS OWN ledger holds (nothing) before parking so the parent can terminate it.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const acct = require(workerData.modulePath);
const accepted = [
  acct.noteBytes({ peerId: 'p', stream: 's', direction: 'out', bytes: 5e9, via: 'relay' }),
  acct.noteBytes({ peerId: 'p', stream: 's', direction: 'in', bytes: 11 }),
  acct.noteBytes({ peerId: 'p', stream: 's', direction: 'sideways', bytes: 7 }),
];
const localRows = acct.rollup({ by: ['peerId'] });
parentPort.postMessage({ accepted, localTotal: localRows.reduce((sum, row) => sum + row.bytes, 0) });
setInterval(() => {}, 1000);
`;

const activeWorkers = new Set();

function spawnWorker() {
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { modulePath: MODULE_PATH } });
  activeWorkers.add(worker);
  return worker;
}

afterEach(async () => {
  for (const worker of activeWorkers) {
    try {
      await worker.terminate();
    } finally {
      activeWorkers.delete(worker);
    }
  }
  accounting._resetPeerTrafficLedgerForTests();
});

/** Poll `read` until it returns a truthy value; the shared helper's deadline is the hang guard. */
function waitUntil(read, label) {
  return waitFor(read, { label });
}

function withTempDataDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-worker-'));
  const prev = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => {
      if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test('a real Worker\'s relay note reaches the main-thread rollup promptly', async () => {
  await withTempDataDir(async () => {
    // Build the main-thread process ledger (and its channel subscription) BEFORE the worker posts.
    accounting.rollup({ by: ['peerId'] });
    const worker = spawnWorker();
    const workerMessage = new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });

    const rows = await waitUntil(() => {
      const found = accounting.rollup({ by: ['peerId', 'stream', 'direction', 'via'] });
      return found.some((row) => row.bytes === 5e9) ? found : null;
    }, 'the worker note reached the main-thread ledger');
    assert.ok(rows, 'the main-thread rollup saw the worker note');
    assert.deepEqual(
      rows.map((row) => `${row.peerId}|${row.stream}|${row.direction}|${row.via}|${row.bytes}`).sort(),
      ['p|s|in|unknown|11', 'p|s|out|relay|5000000000'],
      'both well-formed worker notes crossed; the malformed direction did not',
    );
    // The fast relay ring is fed on the receiving side too.
    assert.equal(accounting.recentRelayBytes({}), 5e9);

    const report = await workerMessage;
    assert.deepEqual(report.accepted, [true, true, false], 'the worker validates before posting');
    assert.equal(report.localTotal, 0, 'the worker ledger records nothing locally');
  });
});

test('the worker never writes the ledger file', async () => {
  await withTempDataDir(async (dir) => {
    accounting._resetPeerTrafficLedgerForTests();
    accounting.rollup({ by: ['peerId'] });
    const worker = spawnWorker();
    await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    await waitUntil(() => accounting.rollup({ by: ['peerId'] }).length > 0, 'the worker note reached the ledger');

    const ledgerPath = path.join(dir, LEDGER_FILE);
    assert.equal(fs.existsSync(ledgerPath), false, 'neither thread persisted the ledger inside the test window');
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(LEDGER_FILE)), [], 'no ledger file and no temp file');
  });
});

test('a worker note is bucketed at the instant the worker noted it, not when it arrived', async () => {
  await withTempDataDir(async () => {
    const hourAgo = Date.now() - 60 * 60_000;
    accounting.rollup({ by: ['peerId'] });
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       const acct = require(workerData.modulePath);
       acct.noteBytes({ peerId: 'p', stream: 's', direction: 'out', bytes: 64, via: 'relay', nowMs: workerData.nowMs });
       parentPort.postMessage('done');
       setInterval(() => {}, 1000);`,
      { eval: true, workerData: { modulePath: MODULE_PATH, nowMs: hourAgo } },
    );
    activeWorkers.add(worker);
    await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    const rows = await waitUntil(
      () => accounting.rollup({ by: ['hourUtc'] }).find((row) => row.bytes === 64) || null,
      'the worker note was recorded',
    );
    assert.ok(rows, 'the note was recorded');
    assert.equal(rows.hourUtc, new Date(hourAgo).toISOString().slice(0, 13), 'the worker supplied the bucket instant');
  });
});
