'use strict';

// The spawn broker.
//
// On Linux libuv starts every child with fork() on the calling thread and then blocks that
// thread in read() until the child execs. The CTM server is 2-3 GB RSS, so each fork copies
// ~970 MB of page tables and freezes the main thread for ~75 ms (40 git calls => 268 ms max
// event-loop lag). This process is forked ONCE at boot and runs those execFile-style calls
// from a ~60 MB address space, where the same 40 calls cost ~1.5 ms.
//
// Protocol (lib/spawn-broker-client.js):
//   server -> broker: { type:'exec', id, file, args, cwd, env, timeout, killSignal, maxBuffer, input,
//                       stream?, bufferResult? }
//                     { type:'cancel', id, signal }
//   broker -> server: { type:'ready', pid }
//                     { type:'spawned', id, pid }
//                     { type:'chunk', id, fd:'stdout'|'stderr', data }   (ONLY when `stream:true`)
//                     { type:'result', id, pid, code, signal, killed, stdout, stderr,
//                       maxBufferExceeded, error }
//
// `stream:true` is ADDITIVE: the box's output
// is shipped chunk-by-chunk while the child runs, and the final `result` stays byte-identical to a
// non-streaming call (buffering and maxBuffer are untouched). Without it, nothing streams.
//
// `bufferResult:false` drops the
// buffering: chunks are streamed ONLY (stream must be true), nothing is kept for the result,
// maxBuffer is ignored so the child is never size-killed, and the `result` carries stdout:'' and
// stderr:''. Absent or true is exactly today's behaviour.
//
// Requires ONLY node built-ins plus packages/shared/platform/process-tree.js (itself node-core only;
// every extra require is one more thing to load (and one more module that could reach back
// into the server) in the process whose whole point is to be small).

const { spawn } = require('node:child_process');
const { killTree, attachedGroupOptions } = require('@memda/shared/platform/process-tree.js');

const DEFAULT_MAX_BUFFER = 1024 * 1024;
const DEFAULT_KILL_SIGNAL = 'SIGTERM';

// id -> { id, child, out, err, outLen, errLen, maxBuffer, killSignal, timer, settled, killed,
//         maxBufferExceeded, stream }
const live = new Map();

function send(message) {
  try {
    // The callback (rather than nothing) matters: node emits an unhandled 'error' on `process`
    // -- which kills the broker -- when a send fails with no callback attached. The server can
    // close the channel mid-flight (shutdown, restart), and that must not be fatal here.
    process.send(message, () => {
      /* expected: EPIPE/ERR_IPC_CHANNEL_CLOSED when the server closed the channel; disconnect owns cleanup */
    });
  } catch {
    /* expected: the IPC channel is gone (parent exiting); the disconnect handler owns cleanup */
  }
}

function toBuffer(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return Buffer.from(String(value));
}

// The whole process TREE of a spawned command dies, so a shell's grandchildren die too.
// The stop is the platform seam's -- POSIX signals the group `-pid` then falls back to the
// pid, win32 runs `taskkill /T /F` (there is no negative-pid kill there, which is what used to
// throw). `platform` is injectable so a Linux test can drive the win32 branch; production passes
// nothing and the seam reads process.platform.
function killGroup(child, signal, platform = process.platform) {
  const pid = Number(child && child.pid);
  if (!Number.isFinite(pid) || pid <= 0) return;
  killTree(pid, { signal, platform }); // never rejects; a tree that already exited is not an error
}

function errorFields(error) {
  if (!error || typeof error !== 'object') return { code: null, errno: null, syscall: null, message: String(error), path: undefined };
  return {
    code: error.code === undefined ? null : error.code,
    errno: error.errno === undefined ? null : error.errno,
    syscall: error.syscall === undefined ? null : error.syscall,
    message: error.message === undefined ? String(error) : error.message,
    path: error.path === undefined ? undefined : error.path,
  };
}

function finish(state, patch = {}) {
  if (state.settled) return;
  state.settled = true;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  live.delete(state.id);
  send({
    type: 'result',
    id: state.id,
    pid: Number.isFinite(Number(state.child.pid)) ? Number(state.child.pid) : null,
    code: patch.code === undefined ? null : patch.code,
    signal: patch.signal === undefined ? null : patch.signal,
    killed: Boolean(state.killed || state.child.killed),
    // A streaming-only exec buffers nothing, so its result carries no stdout/stderr -- the
    // caller already has every byte through `chunk` messages.
    stdout: state.bufferResult ? Buffer.concat(state.out) : '',
    stderr: state.bufferResult ? Buffer.concat(state.err) : '',
    maxBufferExceeded: state.bufferResult ? state.maxBufferExceeded : false,
    error: patch.error || null,
  });
}

// Truncate at the byte bound exactly as node:child_process does (the overflowing chunk is cut
// to whatever room is left) and kill the group on the first overflow.
function pushChunk(state, key, chunk) {
  if (state.maxBufferExceeded) return;
  const remaining = state.maxBuffer - state[key];
  if (chunk.length > remaining) {
    if (remaining > 0) state.chunks(key).push(chunk.subarray(0, remaining));
    state[key] += Math.max(0, remaining);
    state.maxBufferExceeded = true;
    state.killed = true;
    killGroup(state.child, state.killSignal, state.platform);
    return;
  }
  state.chunks(key).push(chunk);
  state[key] += chunk.length;
}

// Ship one live chunk for a STREAMING exec only. `chunk` is a Buffer, and the IPC
// uses the 'advanced' serializer, so it survives the wire intact. Buffering is unaffected — the
// caller's own pushChunk still runs, so `result` is byte-identical to a non-streaming call.
function streamChunk(state, fd, chunk) {
  if (!state.stream || state.settled) return;
  send({ type: 'chunk', id: state.id, fd, data: chunk });
}

// `Infinity` is a valid node:child_process maxBuffer meaning "unbounded" (the IPC uses the
// 'advanced' serializer, so it survives the wire intact); only an absent/NaN/negative value falls
// back to the default.
function resolveMaxBuffer(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_BUFFER;
  const maxBuffer = Number(value);
  return Number.isNaN(maxBuffer) || maxBuffer < 0 ? DEFAULT_MAX_BUFFER : maxBuffer;
}

function handleExec(message) {
  const id = message.id;
  const maxBuffer = resolveMaxBuffer(message.maxBuffer);
  // A streaming-only exec keeps no result buffer and never size-kills. `=== false` so an
  // absent field (every execFile call) keeps today's buffering exactly.
  const bufferResult = message.bufferResult !== false;
  // Resolved once per exec and carried on the state, so every later stop of this child (cancel,
  // timeout, max-buffer overflow, disconnect) kills the tree the same way the spawn options assumed.
  const platform = message.platform || process.platform;
  let child;
  try {
    child = spawn(message.file, Array.isArray(message.args) ? message.args : [], {
      cwd: message.cwd,
      env: message.env,
      ...attachedGroupOptions({ platform }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    // ~node:child_process failure shape for a spawn that never started (invalid args).
    const empty = bufferResult ? Buffer.alloc(0) : '';
    send({
      type: 'result',
      id,
      pid: null,
      code: null,
      signal: null,
      killed: false,
      stdout: empty,
      stderr: empty,
      maxBufferExceeded: false,
      error: errorFields(error),
    });
    return;
  }

  const state = {
    id,
    child,
    out: [],
    err: [],
    stdout: 0,
    stderr: 0,
    maxBuffer,
    platform,
    // stream-only execs buffer nothing (see the module header); the push below is skipped so
    // maxBuffer can never kill such a child.
    bufferResult,
    killSignal: message.killSignal || DEFAULT_KILL_SIGNAL,
    stream: message.stream === true,
    timer: null,
    settled: false,
    killed: false,
    maxBufferExceeded: false,
    chunks(key) {
      return key === 'stdout' ? this.out : this.err;
    },
  };
  live.set(id, state);
  send({ type: 'spawned', id, pid: Number.isFinite(Number(child.pid)) ? Number(child.pid) : null });

  child.stdout.on('data', (chunk) => {
    streamChunk(state, 'stdout', chunk);
    if (state.bufferResult) pushChunk(state, 'stdout', chunk);
  });
  child.stderr.on('data', (chunk) => {
    streamChunk(state, 'stderr', chunk);
    if (state.bufferResult) pushChunk(state, 'stderr', chunk);
  });
  child.stdout.on('error', () => {
    /* expected: the read end can be torn down by our own kill; 'close' still delivers the result */
  });
  child.stderr.on('error', () => {
    /* expected: same as stdout -- a torn-down read end is not a result */
  });
  child.stdin.on('error', () => {
    /* expected: EPIPE when the child never reads stdin (we always close it) */
  });

  const input = toBuffer(message.input);
  try {
    child.stdin.end(input === null ? undefined : input);
  } catch {
    /* expected: stdin already closed/errored; the child's own exit still delivers the result */
  }

  const timeout = Number(message.timeout);
  if (Number.isFinite(timeout) && timeout > 0) {
    state.timer = setTimeout(() => {
      state.killed = true;
      killGroup(child, state.killSignal, state.platform);
    }, timeout);
  }

  // 'error' (ENOENT/EACCES) is followed by 'close'; finish() settles exactly once.
  child.on('error', (error) => finish(state, { error: errorFields(error) }));
  child.on('close', (code, signal) => finish(state, { code, signal }));
}

function handleCancel(message) {
  const state = live.get(message.id);
  if (!state) return;
  state.killed = true;
  killGroup(state.child, message.signal || DEFAULT_KILL_SIGNAL, state.platform);
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  try {
    if (message.type === 'exec') handleExec(message);
    else if (message.type === 'cancel') handleCancel(message);
  } catch (error) {
    send({ type: 'result', id: message.id, pid: null, code: null, signal: null, killed: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), maxBufferExceeded: false, error: errorFields(error) });
  }
});

// The server died or called close() -> every live group gets SIGKILL, then we exit. A
// detached child would otherwise outlive us, since the parent's death no longer reaps it.
process.on('disconnect', () => {
  for (const state of live.values()) {
    state.settled = true;
    killGroup(state.child, 'SIGKILL', state.platform);
  }
  live.clear();
  process.exit(0);
});

send({ type: 'ready', pid: process.pid });
