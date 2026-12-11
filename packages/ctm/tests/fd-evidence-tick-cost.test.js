'use strict';
// @test-inputs: ../lib/fd-evidence.js

// fd-evidence must never call process.report.getReport().
//
// WHY THIS PINS ORDER, NOT A DURATION. getReport() also collects a sub-report from every worker thread
// and waits for each to answer, so a worker stuck in a SYNCHRONOUS NATIVE call — the DB-owner
// quick_check runs for minutes on every boot — blocks the main thread until that call returns. Rather
// than bound a duration, this row pins the property by ORDER: the worker announces
// 'started', blocks in native code for several seconds, then announces 'done'; the main thread waits
// for 'started', captures, and asserts 'done' has NOT arrived. A capture that waited on the worker's
// report cannot return until the worker has finished, so 'done' would already be there.
//
// WHY THE NATIVE BLOCK. On Node v25 a worker in `Atomics.wait` or a tight JS loop answers a report
// request at a V8 safepoint in ~7 ms (measured) — only an uninterruptible native call reproduces the
// stall this fix removes. `worker.terminate()` cannot interrupt it either.
//
// Hermetic (AGENTS.md H-7): every path is under os.tmpdir()/mkdtempSync(); nothing is written in-tree.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const { createFdEvidence } = require('../lib/fd-evidence');

// Several seconds of native sha512 work, so the main thread keeps a large margin before 'done'.
const BLOCK_ITERS = 24_000_000;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fd-evidence-tick-cost-'));
}

/** Resolve the first time the worker posts `want`. */
function messageOnce(worker, want) {
  return new Promise((resolve) => {
    const onMessage = (m) => {
      if (m !== want) return;
      worker.off('message', onMessage);
      resolve();
    };
    worker.on('message', onMessage);
  });
}

// Two event-loop turns: a worker port message is delivered in the poll phase, which runs before the
// check phase a setImmediate fires in — so a 'done' the worker already posted is observed here.
function flush() {
  return new Promise((resolve) => setImmediate(resolve))
    .then(() => new Promise((resolve) => setImmediate(resolve)));
}

/** A worker that says 'started', then blocks in ONE synchronous native call, then says 'done'. */
function startBlockedWorker() {
  return new Worker(`
    const { parentPort } = require('node:worker_threads');
    const crypto = require('node:crypto');
    parentPort.postMessage('started');
    crypto.pbkdf2Sync('fd-evidence-tick-cost', 'salt', ${BLOCK_ITERS}, 64, 'sha512');
    parentPort.postMessage('done');
  `, { eval: true });
}

test('capture() returns while a worker is still blocked in a synchronous native call', async () => {
  const dataDir = tmpDir();
  const worker = startBlockedWorker();
  let doneReceived = false;
  worker.on('message', (m) => { if (m === 'done') doneReceived = true; });
  try {
    await messageOnce(worker, 'started'); // the worker is now in (or entering) pbkdf2Sync
    const res = createFdEvidence().capture({
      dataDir,
      verdict: { cause: 'fd_exhausted', streak: 6, firstAt: Date.now() - 150000, ticks: [] },
    });
    await flush(); // deliver anything the worker already posted before the assertion
    assert.equal(doneReceived, false, 'capture() returned only after the worker finished its native block');
    assert.equal(res.error, null);
    assert.ok(res.bytes > 0, 'capture wrote evidence');
    const evidence = JSON.parse(fs.readFileSync(res.path, 'utf8'));
    assert.equal(evidence.verdict.cause, 'fd_exhausted');
    assert.ok(evidence.fd.kinds, 'the evidence carries a per-kind breakdown');
  } finally {
    await worker.terminate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('no fd-evidence path consults process.report.getReport()', () => {
  const dataDir = tmpDir();
  const originalGetReport = process.report.getReport;
  let reportCalls = 0;
  let spyCalls = 0;
  process.report.getReport = () => {
    reportCalls += 1;
    throw new Error('process.report.getReport() must never be called by fd-evidence');
  };
  try {
    const fdev = createFdEvidence({
      // A `report` dep is no longer read; if any path did read one, this spy would fire.
      report: () => {
        spyCalls += 1;
        return { userLimits: { open_files: { soft: 1, hard: 1 } } };
      },
    });
    fdev.limit();
    fdev.count();
    fdev.breakdown();
    fdev.capture({ dataDir, verdict: { cause: 'fd_exhausted' } });
    assert.equal(reportCalls, 0, 'process.report.getReport() was called');
    assert.equal(spyCalls, 0, 'the injected report dep was called');
  } finally {
    process.report.getReport = originalGetReport;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
