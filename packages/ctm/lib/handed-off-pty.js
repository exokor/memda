'use strict';

// Restart/resume: a PTY master inherited from a previous host process as a stdio fd.
// Wraps the fd exactly like node-pty's own PipeSocket does (pipe_wrap Pipe + net.Socket) and
// exposes the slice of the node-pty surface the session hosts use. The CLI keeps its pid; exit is
// observed as EOF/EIO on the master, so there is no exit code (exitCode: null, exitSource: 'eof').
// NEVER call node-pty destroy()/kill-on-handoff on the OLD side: it SIGHUPs the child.

const net = require('net');
const { EventEmitter } = require('events');
const { killPty } = require('@memda/shared/platform/process-tree.js');

function defaultNative() {
  // Use the same loader as node-pty's UnixTerminal: published packages may
  // supply a platform prebuild without a local build/Release directory.
  return require('node-pty/lib/utils').loadNativeModule('pty').module;
}

function wrapFdAsSocket(fd, paused) {
  const { Pipe, constants: PipeConstants } = process.binding('pipe_wrap');
  const handle = new Pipe(PipeConstants.SOCKET);
  const rc = handle.open(fd);
  if (typeof rc === 'number' && rc < 0) throw new Error(`Pipe.open(${fd}) failed (${rc})`);
  const socket = new net.Socket({ handle, readable: true, writable: true, pauseOnCreate: !!paused });
  socket.setEncoding('utf8');
  return socket;
}

class HandedOffPty extends EventEmitter {
  constructor({ fd, pid, cols, rows, native, paused = false, platform = process.platform } = {}) {
    super();
    if (!Number.isInteger(fd) || fd < 0) throw new Error('HandedOffPty requires an integer fd');
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('HandedOffPty requires a positive pid');
    this._fd = fd;
    this._pid = pid;
    this._cols = cols;
    this._rows = rows;
    // The platform the stop is resolved for. Defaults to process.platform, so every
    // existing caller is unchanged; a test drives the win32 branch from Linux with 'win32'.
    this._platform = platform;
    this._native = native || defaultNative();
    this._exited = false;
    this._socket = wrapFdAsSocket(fd, paused);
    this._socket.on('data', (d) => this.emit('data', d));
    this._socket.on('error', (err) => {
      // EIO is the normal "slave side closed" signal on a PTY master; anything else is still the end of this PTY.
      if (!(err && (err.code === 'EIO' || err.code === 'EAGAIN'))) this.emit('read-error', err);
      if (!(err && err.code === 'EAGAIN')) this._finish();
    });
    this._socket.on('close', () => this._finish());
  }

  _finish() {
    if (this._exited) return;
    this._exited = true;
    this.emit('exit', { exitCode: null, signal: null, exitSource: 'eof' });
  }

  get pid() { return this._pid; }
  get fd() { return this._fd; }
  get cols() { return this._cols; }
  get rows() { return this._rows; }
  get process() { return ''; }

  onData(cb) { this.on('data', cb); return { dispose: () => this.off('data', cb) }; }
  onExit(cb) { this.on('exit', cb); return { dispose: () => this.off('exit', cb) }; }

  resize(cols, rows) {
    if (!(cols > 0) || !(rows > 0)) throw new Error('resize requires positive cols and rows');
    this._native.resize(this._fd, cols, rows, 0, 0);
    this._cols = cols;
    this._rows = rows;
  }

  kill(signal) {
    // The no-argument stop -- what the hosts' own stop paths use -- goes through the
    // platform seam, so win32 never hands a signal to a pid kill (node-pty's own Windows kill()
    // rejects one there; the seam's win32 form is the signal-free call). An explicit signal keeps
    // today's leader-only process.kill, unchanged.
    if (signal === undefined || signal === null) {
      killPty({ pid: this._pid, kill: () => this.destroy() }, { platform: this._platform });
      return;
    }
    try { process.kill(this._pid, signal); }
    catch (err) {
      if (!(err && err.code === 'ESRCH')) throw err; /* expected: ESRCH = the child is already gone */
    }
  }

  destroy() { this._socket.destroy(); }
  pause() { this._socket.pause(); }
  resume() { this._socket.resume(); }
  write(data) { return this._socket.write(data); }
}

module.exports = { HandedOffPty };
