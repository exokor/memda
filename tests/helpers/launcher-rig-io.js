'use strict';

// Rig I/O helpers for tests/test-process-launcher.test.js (a frozen file: lint/file-size-freeze.json),
// kept here so its mocked-clock rigs stay deterministic without growing it.

const fs = require('node:fs');
const { Readable } = require('node:stream');

/** One setImmediate turn: lets every queued microtask and immediate run (no clock read, no sleep). */
function r1Flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * A modelled fs.createReadStream for the DIAG-1 rig. The bundle's completion proof streams its
 * persisted output (readBundleMemberCompletionEvidence); a REAL stream completes on the libuv threadpool
 * in real time, but the rig's drive() only advances mocked timers and flushes one setImmediate per
 * round, so it raced real I/O and, on Linux/arm64, ran out of rounds with the bundle attempt
 * parked at that read. This reads the bytes
 * synchronously and serves an in-memory Readable whose chunks arrive on microtasks the drive loop
 * already flushes. A missing/unreadable file is still an ASYNC stream error, as with fs.
 */
function modelledReadStream(target) {
  let bytes = null;
  try { bytes = fs.readFileSync(target); } catch (error) {
    return new Readable({ read() { this.destroy(error); } });
  }
  return Readable.from([bytes]);
}

module.exports = { r1Flush, modelledReadStream };
