'use strict';

// The op-stamp buffer
// lets a watchdog worker reading shared memory see which op the main thread is
// running WITHOUT asking the (possibly wedged) main thread. This test drives
// enqueueSessionOp directly and asserts the stamp is visible from inside the running
// op and cleared afterward, including on throw, and that behaviour is unchanged
// when no buffer is set (the default / every other caller today).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../lib/headless-term-service');

test('enqueueSessionOp stamps op slots while fn runs and clears them after', async () => {
  const shared = new SharedArrayBuffer(32);
  const buf = new BigInt64Array(shared);
  const opTable = ['none', 'serialize', 'feed'];
  svc.setOpStampBuffer(shared, opTable);
  try {
    let seenDuringRun = null;
    const result = await svc.enqueueSessionOp('deadbeef-cafe', () => {
      seenDuringRun = {
        opStartedAtMs: Number(Atomics.load(buf, 2)),
        packed: Atomics.load(buf, 3),
      };
      return 'ran';
    }, 'serialize');
    assert.equal(result, 'ran');
    assert.ok(seenDuringRun.opStartedAtMs > 0);
    const opCode = Number(seenDuringRun.packed & 0xffffffffn);
    const sid32 = Number(seenDuringRun.packed >> 32n) >>> 0;
    assert.equal(opCode, opTable.indexOf('serialize'));
    assert.equal(sid32.toString(16).padStart(8, '0'), 'deadbeef');
    // cleared in finally after fn returns
    assert.equal(Atomics.load(buf, 2), 0n);
    assert.equal(Atomics.load(buf, 3), 0n);
  } finally {
    svc.setOpStampBuffer(null);
  }
});

test('enqueueSessionOp clears op slots even when fn throws', async () => {
  const shared = new SharedArrayBuffer(32);
  const buf = new BigInt64Array(shared);
  svc.setOpStampBuffer(shared, ['none', 'serialize']);
  try {
    await svc.enqueueSessionOp('deadbeef-cafe', () => {
      assert.notEqual(Atomics.load(buf, 3), 0n);
      throw new Error('boom');
    }, 'serialize');
    assert.equal(Atomics.load(buf, 2), 0n);
    assert.equal(Atomics.load(buf, 3), 0n);
  } finally {
    svc.setOpStampBuffer(null);
  }
});

test('enqueueSessionOp behaviour is unchanged when no buffer is set', async () => {
  svc.setOpStampBuffer(null);
  let ran = false;
  const result = await svc.enqueueSessionOp('session-x', () => {
    ran = true;
    return 42;
  });
  assert.equal(ran, true);
  assert.equal(result, 42);
});

// ---------------------------------------------------------------------------
// The worker half:
// lib/host-self-truth-watchdog.js is the pool host's watchdog starter,
// extracted verbatim so workers/headless-term-worker.js can wire the same
// op-stamp buffer without duplicating the code. These tests prove the extraction
// still hands a real SharedArrayBuffer to this module's op-stamp path (observable
// by running a real enqueueSessionOp and reading the buffer from inside the
// running op) and that the exported op table is unchanged from what used to be
// inlined in workers/session-host-pool-process.js.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXPECTED_OP_TABLE = [
  'none', 'create', 'feed', 'note-input', 'recheck', 'verify-start', 'verify-end',
  'resize', 'set-emit-clamp', 'ack', 'frame-receipt', 'nack', 'client-detached',
  'client-attached', 'keyframe-req', 'frame-undeliverable', 'restore-applied',
  'set-viewing', 'serialize', 'fingerprint', 'getText', 'getTextFull',
  'getViewportText', 'composer-probe', 'getRows', 'reset', 'flush-archive',
  'mirror-status', 'mirrors-report', 'trim-mirrors', 'flush-tail', 'destroy',
  'painted-read', 'drop-painted',
  'serialize-bootstrap', 'painted-seal', 'painted-reopen',
];

let dataDir;
let prevDataDir;

test.before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-self-truth-watchdog-'));
  prevDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
});

test.after(() => {
  if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = prevDataDir;
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

test('HOST_WATCHDOG_OP_TABLE matches the table previously inlined in session-host-pool-process.js', () => {
  const { HOST_WATCHDOG_OP_TABLE } = require('../lib/host-self-truth-watchdog');
  assert.deepEqual(HOST_WATCHDOG_OP_TABLE, EXPECTED_OP_TABLE);
});

test('exports the same interval/threshold/record constants the pool host used inline', () => {
  const {
    HOST_WATCHDOG_INTERVAL_MS,
    HOST_WATCHDOG_THRESHOLD_MS,
    HOST_WATCHDOG_RECORD_MS,
  } = require('../lib/host-self-truth-watchdog');
  assert.equal(HOST_WATCHDOG_INTERVAL_MS, 100);
  assert.equal(HOST_WATCHDOG_THRESHOLD_MS, 500);
  assert.equal(HOST_WATCHDOG_RECORD_MS, 2000);
});

test('startHostSelfTruthWatchdog wires its SharedArrayBuffer into headless-term-service op-stamp', async () => {
  const { startHostSelfTruthWatchdog, HOST_WATCHDOG_OP_TABLE } = require('../lib/host-self-truth-watchdog');
  const svc = require('../lib/headless-term-service');

  const handle = startHostSelfTruthWatchdog({ role: 'test-role', hostId: `test-host-${process.pid}` });
  assert.ok(handle, 'watchdog should start successfully');
  assert.ok(handle.shared instanceof SharedArrayBuffer);
  assert.ok(handle.worker);
  assert.equal(typeof handle.stop, 'function');

  const buf = new BigInt64Array(handle.shared);
  try {
    let seenOpCode = null;
    const result = await svc.enqueueSessionOp('deadbeef-feed', () => {
      const packed = Atomics.load(buf, 3);
      seenOpCode = Number(packed & 0xffffffffn);
      return 'ran';
    }, 'feed');
    assert.equal(result, 'ran');
    assert.equal(seenOpCode, HOST_WATCHDOG_OP_TABLE.indexOf('feed'));
    // cleared after the op finishes, same as the direct headless-op-stamp unit test.
    assert.equal(Atomics.load(buf, 3), 0n);
  } finally {
    handle.stop();
  }
});

test('startHostSelfTruthWatchdog stop() detaches the op-stamp buffer (setOpStampBuffer(null))', async () => {
  const { startHostSelfTruthWatchdog } = require('../lib/host-self-truth-watchdog');
  const svc = require('../lib/headless-term-service');

  const handle = startHostSelfTruthWatchdog({ role: 'test-role', hostId: `test-host-stop-${process.pid}` });
  assert.ok(handle);
  handle.stop();

  // With the buffer detached, enqueueSessionOp must behave exactly like the
  // "no buffer set" case in tests/headless-op-stamp.test.js -- no throw, normal
  // return value.
  const result = await svc.enqueueSessionOp('session-after-stop', () => 42, 'feed');
  assert.equal(result, 42);
});
