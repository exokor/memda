'use strict';

// node-pty's UnixTerminal onexit() keeps the pty read socket alive for
// DESTROY_SOCKET_TIMEOUT_MS (200) after the child exits and then destroys it outright
// (node_modules/node-pty/lib/unixTerminal.js:35,79). Whatever the child wrote and nobody has
// consumed yet goes with it. Under host load the event loop falls more than 200 ms behind, so a
// fast-exiting program's last output is lost.
//
// This wraps that single destroy with a synchronous, non-blocking drain of both places unread bytes
// can be sitting at that moment, in age order, and hands them to the existing 'data' listeners
// before the socket goes away:
//   1. the socket's own readable buffer -- bytes an already-issued read pulled off the master but
//      never delivered (a paused/stalled consumer);
//   2. the master fd itself -- bytes still in the kernel, which is what a starved event loop leaves
//      behind (a synchronous read of the master fd).
// No timer, no delay, no retry: the fd read stops at the first EOF or would-block.

const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');

const DRAIN_CHUNK_BYTES = 64 * 1024;

// The normal ways a drained master read ends: nothing left to read, the master is non-blocking, or
// the slave side is gone. EIO/EBADF are what macOS/Linux return once the child's side has closed.
const DRAIN_DONE_CODES = new Set(['EAGAIN', 'EWOULDBLOCK', 'EIO', 'EBADF']);

// Sockets already wrapped, so installing on the same pty twice is a no-op.
const wrappedSockets = new WeakSet();

// Deliver whatever the socket already read off the master but has not emitted. Readable.read()
// emits the chunk it returns, so the loop both drains the buffer and reaches every 'data' listener,
// decoded exactly as the stream's own encoding would have delivered it.
function drainSocketReadableBuffer(socket) {
  if (typeof socket.read !== 'function') return;
  while (socket.read() !== null) {
    // Chunk already delivered to listeners by read() itself.
  }
}

// Synchronously read the non-blocking master until it is empty, emitting what is found as socket
// 'data'. Emits decoded strings when the socket carries a readableEncoding (node-pty's default
// 'utf8'), Buffers otherwise, so listeners of either kind receive what they expect.
function emitUnreadMasterBytes(fd, socket) {
  const encoding = socket.readableEncoding || null;
  const decoder = encoding ? new StringDecoder(encoding) : null;
  const buffer = Buffer.allocUnsafe(DRAIN_CHUNK_BYTES);
  for (;;) {
    let bytesRead;
    try {
      bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
    } catch (err) {
      // HANDLE: EOF-equivalent codes end the drain normally.
      if (err && DRAIN_DONE_CODES.has(err.code)) return;
      // RETHROW: anything else is unexpected; the caller rethrows it after the original destroy runs.
      throw err;
    }
    if (bytesRead === 0) return;
    const chunk = decoder ? decoder.write(buffer.subarray(0, bytesRead)) : Buffer.from(buffer.subarray(0, bytesRead));
    if (chunk.length > 0) socket.emit('data', chunk);
  }
}

// Wrap proc._socket.destroy so everything still unread is delivered to the socket's 'data'
// listeners immediately before the socket is destroyed. Returns true when installed (or already
// installed), false when the instance has no unix socket/fd (Windows, fakes) and nothing changed.
function drainPtyBeforeDestroy(proc) {
  if (process.platform === 'win32') return false;
  const socket = proc && proc._socket;
  if (!socket || typeof socket.destroy !== 'function') return false;
  const fd = proc.fd;
  if (!Number.isInteger(fd) || fd < 0) return false;
  if (wrappedSockets.has(socket)) return true;
  wrappedSockets.add(socket);

  const originalDestroy = socket.destroy;
  let drained = false;
  socket.destroy = function drainThenDestroy(...args) {
    if (drained || this.destroyed) return originalDestroy.apply(this, args);
    drained = true;
    let readError = null;
    let result;
    try {
      drainSocketReadableBuffer(this);
      emitUnreadMasterBytes(fd, this);
    } catch (err) {
      readError = err;
    } finally {
      // The original destroy always runs, whatever the drain did.
      result = originalDestroy.apply(this, args);
    }
    if (readError) throw readError;
    return result;
  };
  return true;
}

// The node-pty module with spawn() wired through drainPtyBeforeDestroy, so every spawn site keeps
// its own pty.spawn(...) call unchanged.
function withPtyExitDrain(pty) {
  return Object.assign(Object.create(pty), {
    spawn: (...args) => { const proc = pty.spawn(...args); drainPtyBeforeDestroy(proc); return proc; },
  });
}

module.exports = { drainPtyBeforeDestroy, withPtyExitDrain };
