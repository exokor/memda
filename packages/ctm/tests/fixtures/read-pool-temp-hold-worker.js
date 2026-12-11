'use strict';

// Fixture for the worker-termination case: a held decode temp that only terminate() can end.
//
// A REAL worker thread that reproduces the stranded-temp pattern in miniature: it writes a decode temp with the
// REAL naming rule (lib/transcript-source's cacheTempPath, so the name carries this process's pid and
// THIS thread's id) into the REAL cache root, reports it, and then holds its own thread open without
// ever renaming -- exactly the state a pool `worker.terminate()` freezes a thread in (the write
// finished, the rename never ran). Only terminate() can end it: the Atomics.wait is bounded so a broken
// test cannot leave a spinning thread behind, but nothing the test can send resolves it.
//
// The threadId in the temp name is the evidence the fix needs: threads share process.pid, so a dead-pid
// sweep alone cannot see this file.

const fs = require('node:fs');
const path = require('node:path');
const { parentPort, threadId } = require('node:worker_threads');
const { cacheTempPath } = require('../../lib/transcript-source');
const { getDataDir } = require('../../lib/data-dir');

const HOLD_MS = 60_000;

parentPort.postMessage({ type: 'ready', threadId });

parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'write-and-hold') return;
  const dir = path.join(getDataDir(), 'transcript-archive-cache', String(msg.key || 'ac1d'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '0.bin');
  const tmp = cacheTempPath(file);
  fs.writeFileSync(tmp, Buffer.from('decode temp held mid-publish'), { flag: 'wx' });
  parentPort.postMessage({ type: 'wrote', tmp, threadId });
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  Atomics.wait(gate, 0, 0, HOLD_MS);
});
