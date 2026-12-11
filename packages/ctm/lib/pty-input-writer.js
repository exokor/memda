'use strict';

// Keystrokes must never
// touch the libuv threadpool. node-pty's own `write()` queues through fs.write (async,
// threadpool-backed) -- see node_modules/node-pty/lib/unixTerminal.js's CustomWriteStream.
// This module bypasses that entirely: it writes directly to the PTY master fd
// (node-pty's `proc.fd`, O_NONBLOCK per node_modules/node-pty/src/unix/pty.cc:414) using
// fs.writeSync on the EVENT LOOP -- a synchronous syscall, zero thread-pool involvement --
// and only ever uses `schedule` to retry: EAGAIN paced on the loop with bounded backoff,
// never a setImmediate spin (a PTY master returns EAGAIN whenever the slave's input queue
// is full because the CLI isn't reading stdin -- common while a CLI is busy -- so retrying
// via setImmediate would busy-spin the host's event loop at 100% for up to maxRetryMs,
// starving every other hosted session's output). Both
// workers/session-host-pool-process.js and workers/session-host-process.js construct one
// of these per PTY at spawn time and route every 'input' frame through it instead of
// calling ptyProcess.write() (enforced by bin/pty-input-path-lint.js).
//
// R7-G11: on Windows a ConPTY has NO master fd -- node-pty leaves `proc.fd` undefined and
// `proc.pid` 0 (the pipe is internal to the win32 agent) -- so the fd sink above cannot be
// built at all and input would be dropped. Both session hosts therefore pass the whole PTY
// OBJECT (`pty: proc`) and the writer derives its sink by CAPABILITY, never by platform name:
// a numeric `pty.fd` selects the fs.writeSync sink described above; otherwise the pty object's
// own `write()` -- node-pty's win32 path into the ConPTY input pipe -- is the sink. A bare
// numeric `fd`, or an explicit `write(data)`, stays accepted for callers/tests that hold
// neither a whole pty nor one with the other half. The pty sink has no partial-write or EAGAIN
// story (node-pty queues the whole chunk on its socket), so a chunk lands whole or throws; the
// outcome shape, ordering, retry backoff and dispose() semantics are identical on both sinks.
//
// Pure and injectable on purpose (pty/fd/write/writeSync/schedule/maxRetryMs/onOutcome are all
// constructor options) so tests/pty-input-writer.test.js can exercise EAGAIN storms,
// partial writes, poisoned chunks and the no-fd pty sink without a real PTY.
//
// Semantics:
//  - FIFO per writer: chunks are written in call order; a chunk is never skipped ahead of
//    an earlier one still in flight.
//  - Partial writes advance the chunk's byte offset; the remainder is retried.
//  - EAGAIN -> schedule(retry, delayMs) until `maxRetryMs` elapses since the chunk was
//    queued, then the chunk is dropped with outcome 'failed' code 'EAGAIN_TIMEOUT'. The
//    delay backs off exponentially per chunk (1, 2, 4, 8, 16, 32, 50, 50, ... ms), paced
//    on the event loop via setTimeout -- never a setImmediate busy-spin.
//  - Any OTHER errno -> outcome 'failed' with that code; the queue is NOT cleared -- the
//    next chunk is attempted independently. A poisoned chunk must not freeze the terminal
//    the way node-pty's own internal write queue does today.
//  - dispose() drops every still-queued chunk, reporting each as outcome 'failed' code
//    'DISPOSED', and makes the writer permanently inert.

// A2 (ack-epoch): the epoch of the frame this chunk was queued for, or undefined for a caller
// that sent none (legacy). Bounded here, so a bad wire value can never become a reported epoch.
function normalizeInputEpoch(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : undefined;
}

function createPtyInputWriter({
  // The pty object itself is the preferred input: the sink is derived from it below (numeric pty.fd
  // -> direct-write sink; pty.write() -> the no-fd ConPTY sink). A bare numeric `fd`, or an
  // explicit `write(data)`, is accepted for callers/tests that hold neither a whole pty nor one
  // with the other half.
  pty,
  fd,
  write,
  writeSync = require('fs').writeSync,
  // Bounded backoff on the event loop, never a setImmediate busy-spin (see header
  // comment). `t.unref?.()` keeps this from holding the process open by itself.
  schedule = (fn, delayMs) => {
    const t = setTimeout(fn, delayMs);
    t.unref?.();
    return t;
  },
  maxRetryMs = 5000,
  onOutcome,
} = {}) {
  // Capability, not platform name: a numeric fd means the direct-write sink; otherwise the pty
  // object's own write() (a ConPTY has no master fd). Derived from `pty` when given, else the
  // explicit options. One of the two must be resolvable.
  const sinkFd = pty ? pty.fd : fd;
  const sinkWrite = pty ? (typeof pty.write === 'function' ? (data) => pty.write(data) : undefined) : write;
  const hasFd = Number.isFinite(sinkFd);
  if (!hasFd && typeof sinkWrite !== 'function') {
    throw new Error('createPtyInputWriter requires a pty, a numeric fd or a write() sink');
  }

  const queue = [];
  let disposed = false;
  let draining = false;

  function reportOutcome(chunk, outcome, code) {
    if (typeof onOutcome !== 'function') return;
    try {
      onOutcome({
        inputSeq: chunk.inputSeq,
        inputEpoch: chunk.inputEpoch,
        bytes: chunk.bytes,
        outcome,
        code,
        retries: chunk.retries,
        ms: Date.now() - chunk.startedAt,
      });
    } catch { /* expected: a throwing outcome hook must never break the writer's own drain loop */ }
  }

  // One write attempt for the head-of-queue chunk. Never loops internally on
  // EAGAIN or a short partial write -- callers always come back through
  // `schedule`, so a slow/blocked reader on the other end of the PTY can never
  // turn this into a busy spin on the event loop.
  // Write one chunk's remaining bytes to the selected sink, advancing chunk.offset. The fd sink
  // may take a short write (partial) or EAGAIN; the pty sink delivers the whole chunk or throws.
  function writeChunk(chunk) {
    if (hasFd) {
      const n = writeSync(sinkFd, chunk.buf, chunk.offset, chunk.buf.length - chunk.offset);
      chunk.offset += Number(n) || 0;
      return chunk.offset >= chunk.buf.length ? { done: true } : { partial: true };
    }
    sinkWrite(chunk.buf.subarray(chunk.offset));
    chunk.offset = chunk.buf.length;
    return { done: true };
  }

  function attemptChunk(chunk) {
    try {
      return writeChunk(chunk);
    } catch (err) {
      if (err && err.code === 'EAGAIN') return { eagain: true };
      return { error: err };
    }
  }

  function pump() {
    if (draining || disposed) return;
    draining = true;
    try {
      while (queue.length) {
        const chunk = queue[0];
        const result = attemptChunk(chunk);
        if (result.done) {
          queue.shift();
          reportOutcome(chunk, 'written');
          continue;
        }
        if (result.eagain) {
          // Exponential backoff from this chunk's retry count, capped at 50ms:
          // 1, 2, 4, 8, 16, 32, 50, 50, ... . Computed from the count BEFORE this
          // retry so the very first EAGAIN paces at 1ms, not 2ms.
          const delayMs = Math.min(50, 1 << Math.min(chunk.retries, 6));
          chunk.retries += 1;
          if (Date.now() - chunk.startedAt >= maxRetryMs) {
            queue.shift();
            reportOutcome(chunk, 'failed', 'EAGAIN_TIMEOUT');
            continue; // a poisoned/starved chunk must not block the next one
          }
          schedule(pump, delayMs);
          return;
        }
        if (result.error) {
          queue.shift();
          reportOutcome(chunk, 'failed', result.error.code || String(result.error.message || result.error));
          continue;
        }
        // Partial write with no error and no EAGAIN: progress was made, so come
        // back immediately (delay 0) rather than pacing like an EAGAIN retry --
        // only a stalled reader (EAGAIN) should be paced, not real progress.
        schedule(pump, 0);
        return;
      }
    } finally {
      draining = false;
    }
  }

  return {
    write(data, meta = {}) {
      if (disposed) return { queuedBytes: 0 };
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
      const chunk = {
        buf,
        offset: 0,
        inputSeq: Number(meta.inputSeq) || 0,
        inputEpoch: normalizeInputEpoch(meta.inputEpoch),
        bytes: buf.length,
        startedAt: Date.now(),
        retries: 0,
      };
      queue.push(chunk);
      pump();
      let queuedBytes = 0;
      for (const c of queue) queuedBytes += c.buf.length - c.offset;
      return { queuedBytes };
    },
    pending() {
      if (!queue.length) return { chunks: 0, bytes: 0, oldestMs: 0 };
      let bytes = 0;
      let oldest = queue[0].startedAt;
      for (const c of queue) {
        bytes += c.buf.length - c.offset;
        if (c.startedAt < oldest) oldest = c.startedAt;
      }
      return { chunks: queue.length, bytes, oldestMs: Date.now() - oldest };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      while (queue.length) {
        const chunk = queue.shift();
        reportOutcome(chunk, 'failed', 'DISPOSED');
      }
    },
  };
}

// The wire shape of the optional epoch: present ONLY when the frame carried a valid one, so a
// legacy (epoch-less) frame keeps its exact legacy ack fields.
function inputEpochFields(raw) {
  const epoch = normalizeInputEpoch(raw);
  return epoch ? { inputEpoch: epoch } : {};
}

module.exports = { createPtyInputWriter, normalizeInputEpoch, inputEpochFields };
