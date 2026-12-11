'use strict';

// process.stdout/stderr are files inherited from the supervisor, and Node writes
// a file stdio stream synchronously on the main thread ("Files: synchronous on
// POSIX"). When the disk is busy (Linux state D) one console line can block the
// event loop for seconds, and every MCP tool call times out with it. This module
// hands each formatted line to a log-writer worker thread that performs the
// fs.writeSync on the inherited fd, so the main thread only does util.format and
// a postMessage. Fatal-path output (uncaughtException/exit) stays synchronous —
// see flushSync() and the crash path in agent.js.
//
// The worker body lives in this same file (the `isMainThread` branch below) and
// is reached with `new Worker(__filename, { workerData })`. The repo's other
// threads (workers/event-loop-watchdog.js, workers/runtime-worker.js) use a
// separate file under packages/agent/workers/; that directory has a 0 silent-catch
// ceiling and this change adds exactly one new module, so the worker is
// co-located here — the same "a real module file, not eval'd code" shape, one
// file. The fd numbers are inherited by the thread (same process fd table).

const fs = require('node:fs');
const util = require('node:util');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { boolFlag } = require('./env-flags');
const { timestampsEnabled } = require('./console-timestamp');

const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MiB
const INSTALLED_KEY = Symbol.for('memda.console-log-writer.installed');
const METHODS = ['log', 'warn', 'error'];
// Node's console sends log/info/debug to stdout and warn/error to stderr; keep
// that split so the supervisor's two inherited files stay meaningful.
const METHOD_FD = { log: 'out', warn: 'err', error: 'err' };
const WRITE = 'write';

// ── worker thread ─────────────────────────────────────────────────────────────
if (!isMainThread) startLogWriterWorker();

function startLogWriterWorker() {
  const runtime = workerData || {};
  const fds = runtime.fds || { out: 1, err: 2 };
  // One write per message, in arrival order, so lines reach the fd in the order
  // the main thread posted them; the ack is what releases the main-side buffer.
  parentPort.on('message', (message) => {
    if (!message || message.type !== WRITE) return;
    const fd = message.fd === 'err' ? fds.err : fds.out;
    try {
      fs.writeSync(fd, message.text);
    } catch {
      /* expected: the parent may have closed the fd, or the disk may reject the
         write; a single lost console line must not stop the writer from draining
         every later line */
    }
    parentPort.postMessage({ type: 'ack', seq: message.seq });
  });
  parentPort.postMessage({ type: 'ready' });
}

function dropMarker(n) {
  return `[log-writer] dropped ${n} lines`;
}

// ── main thread ───────────────────────────────────────────────────────────────
function installConsoleLogWriter(options = {}) {
  const target = options.target || console;
  const env = options.env || process.env;
  const fds = options.fds || { out: 1, err: 2 };
  const pid = options.pid !== undefined ? options.pid : process.pid;
  const maxBufferBytes = Number.isFinite(options.maxBufferBytes) && options.maxBufferBytes > 0
    ? options.maxBufferBytes
    : DEFAULT_MAX_BUFFER_BYTES;
  const enabled = options.enabled !== undefined
    ? !!options.enabled
    : boolFlag('MEMDA_CONSOLE_LOG_WORKER', true);

  if (!enabled) return false;
  if (target[INSTALLED_KEY]) return false;

  let worker;
  try {
    worker = new Worker(__filename, { workerData: { fds } });
  } catch (err) {
    // REPORT: errorSink isn't loaded this early in boot; the caller falls back to
    // the synchronous console-timestamp path when this returns false.
    report('console log writer worker failed to start', err);
    return false;
  }
  // unref: the log-writer thread is a pure writer, so it must never be the reason
  // the daemon stays alive — shutdown is not blocked on draining it, and acks
  // still arrive while the process runs.
  worker.unref();

  const state = {
    worker, fds, maxBufferBytes,
    prefixEnabled: timestampsEnabled(env),
    pid,
    queue: [], queuedBytes: 0, inFlight: null, seq: 0, droppedLines: 0,
    degraded: false, closed: false, handle: null,
  };

  worker.on('message', (message) => onAck(state, message));
  worker.on('error', (err) => onWorkerGone(state, err));
  worker.on('exit', (code) => {
    if (!state.closed) onWorkerGone(state, new Error(`log-writer worker exited with code ${code}`));
  });

  for (const method of METHODS) {
    target[method] = (...args) => write(state, method, args);
  }
  Object.defineProperty(target, INSTALLED_KEY, { value: true, configurable: false, enumerable: false });

  const handle = {
    installed: true,
    worker,
    flushSync: () => flushSync(state),
    close: () => closeWriter(state),
    isDegraded: () => state.degraded,
    pendingLines: () => (state.inFlight ? 1 : 0) + state.queue.length,
    droppedLines: () => state.droppedLines,
  };
  state.handle = handle;
  return handle;
}

function inFlightBytes(state) {
  return state.inFlight ? state.inFlight.bytes : 0;
}

function formatLine(state, args) {
  const line = state.prefixEnabled
    ? util.format(`[${new Date().toISOString()}] [${state.pid}]`, ...args)
    : util.format(...args);
  return line.endsWith('\n') ? line : `${line}\n`;
}

function write(state, method, args) {
  const fd = METHOD_FD[method] || 'out';
  const text = formatLine(state, args);
  if (state.degraded || state.closed) {
    writeSync(state, fd, text);
    return;
  }
  const bytes = Buffer.byteLength(text);
  // Bound the bytes the main side is holding (in flight + queued). Above
  // the bound drop the OLDEST queued lines; a line is only dropped before it is
  // posted, so the worker never writes a line the buffer already discarded.
  while (state.queuedBytes + inFlightBytes(state) + bytes > state.maxBufferBytes && state.queue.length > 0) {
    const dropped = state.queue.shift();
    state.queuedBytes -= dropped.bytes;
    state.droppedLines += 1;
  }
  if (state.queuedBytes + inFlightBytes(state) + bytes > state.maxBufferBytes) {
    state.droppedLines += 1;
    return;
  }
  enqueue(state, { text, fd, bytes });
}

function enqueue(state, entry) {
  state.queue.push(entry);
  state.queuedBytes += entry.bytes;
  pump(state);
}

// Post at most one line ahead of the worker's ack: that single unacked line is
// "posted but not yet acknowledged", and everything behind it is still droppable.
function pump(state) {
  if (state.degraded || state.closed || state.inFlight || !state.worker) return;
  const next = state.queue.shift();
  if (!next) return;
  state.queuedBytes -= next.bytes;
  state.seq += 1;
  next.seq = state.seq;
  state.inFlight = next;
  try {
    state.worker.postMessage({ type: WRITE, seq: next.seq, fd: next.fd, text: next.text });
  } catch (err) {
    // HANDLE: postMessage throws only when the worker is gone — degrade, drain
    // this line and everything queued synchronously, then report.
    onWorkerGone(state, err);
  }
}

function onAck(state, message) {
  if (!message || message.type !== 'ack') return;
  if (!state.inFlight || message.seq !== state.inFlight.seq) return;
  state.inFlight = null;
  // Once the writer has caught up (nothing left queued), emit the single
  // counted marker for everything dropped while it was blocked.
  if (state.queue.length === 0 && state.droppedLines > 0 && !state.degraded) {
    const n = state.droppedLines;
    state.droppedLines = 0;
    const text = `${dropMarker(n)}\n`;
    enqueue(state, { text, fd: 'err', bytes: Buffer.byteLength(text) });
    return;
  }
  pump(state);
}

function onWorkerGone(state, err) {
  if (state.closed || state.degraded) return;
  state.degraded = true;
  // Never lose lines silently: drain the unacked line and the queue synchronously
  // on the main thread before falling back to synchronous writes for later lines.
  if (state.inFlight) {
    writeSync(state, state.inFlight.fd, state.inFlight.text);
    state.inFlight = null;
  }
  while (state.queue.length > 0) {
    const entry = state.queue.shift();
    state.queuedBytes -= entry.bytes;
    writeSync(state, entry.fd, entry.text);
  }
  report('console log writer worker exited; falling back to synchronous console writes', err);
}

function writeSync(state, fd, text) {
  try {
    fs.writeSync(state.fds[fd] !== undefined ? state.fds[fd] : (fd === 'err' ? 2 : 1), text);
  } catch {
    /* expected: this is the fallback write path on a flaky/closed fd; a failed
       log line must not throw out of a console method */
  }
}

function flushSync(state) {
  // On a crash the still-in-flight line may also be written by the worker (it may
  // already be mid-write when we stop posting) — a duplicate line beats a lost one
  // on the fatal path, so this does not try to coordinate with the worker.
  if (state.inFlight) {
    writeSync(state, state.inFlight.fd, state.inFlight.text);
    state.inFlight = null;
  }
  while (state.queue.length > 0) {
    const entry = state.queue.shift();
    state.queuedBytes -= entry.bytes;
    writeSync(state, entry.fd, entry.text);
  }
  if (state.droppedLines > 0) {
    writeSync(state, 'err', `${dropMarker(state.droppedLines)}\n`);
    state.droppedLines = 0;
  }
}

async function closeWriter(state) {
  if (state.closed) return { ok: true, alreadyClosed: true };
  state.closed = true;
  const worker = state.worker;
  state.worker = null;
  if (worker) {
    worker.removeAllListeners('message');
    worker.removeAllListeners('error');
    // terminate() rather than a flush: the worker may be blocked in writeSync on
    // a wedged fd, and flushing here would move that block onto the caller. This
    // is teardown (tests, shutdown), never a path that must deliver the tail.
    try {
      await worker.terminate();
    } catch {
      /* expected: terminate() rejects only when the worker already exited; there
         is nothing left to clean up */
    }
  }
  return { ok: true };
}

function report(message, err) {
  try {
    process.stderr.write(`[memda] ${message}: ${(err && err.message) || err}\n`);
  } catch {
    /* expected: reporting a log-writer failure must never throw; there is no
       other sink available this early in boot */
  }
}

module.exports = { installConsoleLogWriter, DEFAULT_MAX_BUFFER_BYTES };
