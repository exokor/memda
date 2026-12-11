'use strict';

// Drop-in execFile/exec for the CTM
// server process.
//
// Adds
// spawnStreaming() beside execFile/exec: a launch that needs LIVE output, a process group, or stdin
// input. Brokered the same way, with `bufferResult:false` so the broker streams
// chunks and never buffers or size-kills a result the caller already read. The launch records the
// SYNCHRONOUS time of every NATIVE launch (this module's runNative and spawnStreaming's native
// path) per `label|site`, so a fork() stall names its call site (see lib/spawn-attribution.js).
//
// On Linux libuv starts every child with fork() on the calling thread, which blocks until the
// child execs; from a multi-GB server that is tens of milliseconds per spawn and noticeable typing stalls per
// minute. This module ships the call over IPC to a small long-lived broker process
// (workers/spawn-broker-process.js) instead, which forks from its own ~60 MB address space.
//
// Rules:
//   Every call sends env and cwd explicitly -- the broker NEVER uses its own.
//   Wait up to readyWaitMs for readiness; restart an exited broker on the next call; only
//        if start fails or times out run that call natively (counted, warned at most 1/min).
//   Broker death rejects every in-flight call with code CTM_SPAWN_BROKER_EXITED.
//   Route through the broker ONLY in a process that called startBroker() and has not set
//        CTM_SPAWN_BROKER=0. Any other process gets node:child_process, unchanged.

const util = require('node:util');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { boolFlag } = require('./env-flags');
// The repository's ONE place that turns a
// user-authored command string into the program + argv a shell must run. Pure, node built-ins only,
// so it never widens the host's frozen module closure (lib/process-launch.js rides in that closure).
const { userCommandInvocation } = require('@memda/shared/platform/shell.js');
// spawn-attribution and spawn-broker-client are needed only on the brokered path, i.e. in the one
// process that called startBroker(). Every other importer -- the session-host pool loads this
// module through host-registry.js and systemd-scope.js -- gets a pure pass-through and must not pay
// for, or widen its frozen module closure with, the broker machinery.
let attributionModule = null;
function attribution() {
  if (attributionModule === null) attributionModule = require('./spawn-attribution');
  return attributionModule;
}
function SpawnBrokerClient() {
  return require('./spawn-broker-client').SpawnBrokerClient;
}

const DEFAULT_MAX_BUFFER = 1024 * 1024;
const NATIVE_FALLBACK_WARN_INTERVAL_MS = 60_000;

// Options the broker does NOT implement. A caller that sets one of these must get node's own
// execFile unchanged -- never a brokered call that silently ignores the option (a dropped
// `shell: true` runs the literal binary, a dropped `uid` runs as the wrong user).
const UNSUPPORTED_OPTIONS = Object.freeze([
  'shell',
  'uid',
  'gid',
  'argv0',
  'detached',
  'stdio',
  'windowsVerbatimArguments',
]);

let brokerClient = null;
let brokerStarted = false;
let lastNativeFallbackWarnAt = 0;
const counters = { brokered: 0, nativeFallback: 0 };

function flagOn() {
  return boolFlag('CTM_SPAWN_BROKER', true);
}

function shouldRoute() {
  return brokerStarted && brokerClient !== null && flagOn();
}

function captureSite() {
  try {
    return attribution().captureSite();
  } catch {
    /* expected: attribution is measurement only; it must never break a spawn */
    return undefined;
  }
}

function cmdFor(file, args) {
  return args.length === 0 ? String(file) : `${file} ${args.join(' ')}`;
}

function normalizeArgs(args, options, callback) {
  // node:child_process.execFile(file, args?, options?, callback?)
  if (typeof args === 'function') {
    callback = args;
    args = [];
    options = {};
  }
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  if (args === undefined || args === null) args = [];
  else if (!Array.isArray(args)) {
    options = args;
    args = [];
  }
  if (options === undefined || options === null || typeof options !== 'object') options = {};
  return { args, options, callback: typeof callback === 'function' ? callback : null };
}

// node:child_process accepts `Infinity` as "unbounded" -- Number.isFinite() alone would turn it
// into the 1 MB default and truncate real output into a ERR_CHILD_PROCESS_STDIO_MAXBUFFER error,
// so only an absent/NaN/negative value falls back to the default.
function resolveMaxBuffer(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_BUFFER;
  const maxBuffer = Number(value);
  return Number.isNaN(maxBuffer) || maxBuffer < 0 ? DEFAULT_MAX_BUFFER : maxBuffer;
}

// True when the caller passed an option the broker cannot honour (see UNSUPPORTED_OPTIONS).
function usesUnsupportedOptions(options) {
  return UNSUPPORTED_OPTIONS.some((name) => options[name] !== undefined);
}

function resolveTimeout(value) {
  const timeout = Number(value);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : 0;
}

function decode(value, encoding) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value || []);
  if (encoding === 'buffer') return buffer;
  return buffer.toString(encoding);
}

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function noteNativeFallback(reason) {
  counters.nativeFallback += 1;
  const now = Date.now();
  if (now - lastNativeFallbackWarnAt < NATIVE_FALLBACK_WARN_INTERVAL_MS) return;
  lastNativeFallbackWarnAt = now;
  console.warn(`[spawn-broker] native fallback: ${reason}`);
}

// The synchronous part of a native launch is the fork()/posix_spawn the
// calling thread blocks in -- 60-100 ms from a multi-GB server, and the thing this whole design
// exists to move off the main thread. Measured with process.hrtime.bigint() immediately around the
// call, so nothing else (an async continuation, a timer) can contaminate it.
function startSyncClock() {
  return process.hrtime.bigint();
}

function elapsedMsSince(startedNs) {
  return Number(process.hrtime.bigint() - startedNs) / 1e6;
}

// Report one native launch's synchronous time. Never throws: measurement must never break a spawn.
function reportNativeSync(child, file, args, startedNs) {
  try {
    attribution().noteNativeSync({ child, file, args, syncMs: elapsedMsSince(startedNs) });
  } catch {
    /* expected: attribution is measurement only; it must never break a spawn */
  }
}

// The returned ChildProcessLike: pid/kill/on/once only -- callers use the callback or the
// promise form, and buffering is the whole point (no stdout/stderr streams to hand out).
function createHandle() {
  const emitter = new EventEmitter();
  const handle = {
    pid: undefined,
    brokered: false,
    exitCode: null,
    signalCode: null,
    _emitter: emitter,
    _abortHandler: null,
    _cancel: null,
    kill(signal = 'SIGTERM') {
      if (typeof handle._cancel !== 'function') return false;
      try {
        handle._cancel(signal);
        return true;
      } catch {
        /* expected: the broker exited between the caller's check and the kill */
        return false;
      }
    },
    on(event, listener) {
      emitter.on(event, listener);
      return handle;
    },
    once(event, listener) {
      emitter.once(event, listener);
      return handle;
    },
    off(event, listener) {
      emitter.removeListener(event, listener);
      return handle;
    },
    removeListener(event, listener) {
      emitter.removeListener(event, listener);
      return handle;
    },
  };
  return handle;
}

// bytes -> (error|null, stdout, stderr) shaped exactly like node:child_process.execFile's.
// `killed`/`signal` are set only where node sets them (a process that exited non-zero or on a
// signal); a spawn that never started (ENOENT) and a maxBuffer overflow carry neither.
function resultToOutcome(result, cmd, encoding, maxBuffer) {
  const stdout = decode(result.stdout, encoding);
  const stderr = decode(result.stderr, encoding);
  if (result.error) {
    const error = new Error(result.error.message || `spawn ${cmd} failed`);
    if (result.error.code !== null && result.error.code !== undefined) error.code = result.error.code;
    if (result.error.errno !== null && result.error.errno !== undefined) error.errno = result.error.errno;
    if (result.error.syscall !== null && result.error.syscall !== undefined) error.syscall = result.error.syscall;
    if (result.error.path !== undefined && result.error.path !== null) error.path = result.error.path;
    error.cmd = cmd;
    error.stdout = stdout;
    error.stderr = stderr;
    return { error, stdout, stderr };
  }
  if (result.maxBufferExceeded) {
    const stream = Buffer.isBuffer(result.stdout) && result.stdout.length >= maxBuffer ? 'stdout' : 'stderr';
    const error = new RangeError(`${stream} maxBuffer length exceeded`);
    error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    error.cmd = cmd;
    error.stdout = stdout;
    error.stderr = stderr;
    return { error, stdout, stderr };
  }
  if (result.code === 0 && !result.signal) return { error: null, stdout, stderr };
  const error = new Error(`Command failed: ${cmd}\n${Buffer.isBuffer(stderr) ? '' : stderr}`);
  error.killed = Boolean(result.killed);
  error.code = result.code === undefined ? null : result.code;
  error.signal = result.signal === undefined ? null : result.signal;
  error.cmd = cmd;
  error.stdout = stdout;
  error.stderr = stderr;
  return { error, stdout, stderr };
}

function emptyOutput(encoding) {
  return encoding === 'buffer' ? Buffer.alloc(0) : '';
}

// `options.onChunk(fd, data)` is a SERVER-SIDE streaming hook, never a node option.
// It is peeled off here so no native execFile path ever receives a function it would only ignore.
function withStreamHook(options) {
  if (typeof options.onChunk !== 'function') return { options, onChunk: null };
  const stripped = { ...options };
  delete stripped.onChunk;
  return { options: stripped, onChunk: options.onChunk };
}

function runBrokered(file, args, options, callback, handle, onChunk) {
  const client = brokerClient;
  const encoding = options.encoding || 'utf8';
  const maxBuffer = resolveMaxBuffer(options.maxBuffer);
  const timeout = resolveTimeout(options.timeout);
  const killSignal = options.killSignal || 'SIGTERM';
  const cmd = cmdFor(file, args);
  const startedAt = performance.now();
  const site = captureSite();
  let requestId = null;
  let settled = false;

  const finish = (error, stdout, stderr) => {
    if (settled) return;
    settled = true;
    if (handle._abortHandler) {
      try { options.signal?.removeEventListener?.('abort', handle._abortHandler); } catch { /* expected: a foreign AbortSignal need not implement removal */ }
      handle._abortHandler = null;
    }
    handle._cancel = null;
    callback?.(error, stdout, stderr);
    try {
      handle._emitter.emit('exit', handle.exitCode, handle.signalCode);
      handle._emitter.emit('close', handle.exitCode, handle.signalCode);
    } catch {
      /* expected: a caller's 'exit'/'close' listener threw; an event must never break the callback */
    }
  };

  // Already-aborted signal: node never spawns at all.
  if (options.signal?.aborted) {
    const error = abortError();
    error.cmd = cmd;
    finish(error, emptyOutput(encoding), emptyOutput(encoding));
    return;
  }

  counters.brokered += 1;
  const request = client.request({
    file,
    args,
    cwd: options.cwd ?? process.cwd(), // Never the broker's own cwd
    env: options.env ?? process.env, // Never the broker's own env
    timeout,
    killSignal,
    maxBuffer,
    input: options.input === undefined ? null : options.input,
    onId: (id) => { requestId = id; },
    onSpawned: (pid) => { handle.pid = pid; },
    onChunk: onChunk || undefined,
  });
  handle._cancel = (signal) => client.cancel(requestId, signal);

  if (options.signal) {
    const onAbort = () => {
      if (requestId !== null) client.cancel(requestId, killSignal);
      const error = abortError();
      error.cmd = cmd;
      finish(error, emptyOutput(encoding), emptyOutput(encoding));
    };
    handle._abortHandler = onAbort;
    options.signal.addEventListener('abort', onAbort, { once: true });
  }

  request.then((result) => {
    attribution().noteBrokered({
      file,
      args,
      wallMs: performance.now() - startedAt,
      failed: result.code !== 0 || Boolean(result.signal) || Boolean(result.error) || Boolean(result.maxBufferExceeded),
      site,
    });
    if (settled) return;
    handle.exitCode = result.code === undefined ? null : result.code;
    handle.signalCode = result.signal === undefined ? null : result.signal;
    const outcome = resultToOutcome(result, cmd, encoding, maxBuffer);
    finish(outcome.error, outcome.stdout, outcome.stderr);
  }, (error) => {
    // Broker death (or a send failure) fails this call -- it is never retried silently.
    attribution().noteBrokered({ file, args, wallMs: performance.now() - startedAt, failed: true, site });
    if (settled) return;
    finish(error, emptyOutput(encoding), emptyOutput(encoding));
  });
}

// Only reached when the broker could not start (or timed out). The call still happens, with
// node's own execFile, and is counted + warned about so a broken broker is visible in telemetry.
function runNative(file, args, options, callback, handle, reason, onChunk) {
  noteNativeFallback(reason);
  handle.brokered = false;
  // Time the synchronous call ONLY (the fork the caller's thread blocks in). The execFile call
  // itself is left byte-for-byte as it was -- it is a ledgered main-thread launch site, and the lint
  // keys exemptions by line text (a change here alters bindings, never a ledgered call line).
  const syncStartedNs = startSyncClock();
  const child = childProcess.execFile(file, args, options, callback === null ? undefined : callback);
  reportNativeSync(child, file, args, syncStartedNs);
  handle._nativeChild = child;
  handle.pid = child.pid;
  handle._cancel = (signal) => { child.kill(signal); };
  // The fallback still delivers live chunks (from the child's own streams), so a caller
  // that asked for streaming keeps it even when the broker is down. Chunks carry no result and can
  // never change the callback's (err, stdout, stderr).
  if (typeof onChunk === 'function') {
    try {
      child.stdout?.on('data', (chunk) => onChunk('stdout', chunk));
      child.stderr?.on('data', (chunk) => onChunk('stderr', chunk));
    } catch {
      /* expected: an injected stub child may expose no streams; the call's own result is unaffected */
    }
  }
  child.once('spawn', () => { handle.pid = child.pid; });
  child.on('exit', (code, signal) => {
    handle.exitCode = code;
    handle.signalCode = signal;
    try { handle._emitter.emit('exit', code, signal); } catch { /* expected: a caller's listener threw */ }
  });
  child.on('close', (code, signal) => {
    handle.exitCode = code;
    handle.signalCode = signal;
    try { handle._emitter.emit('close', code, signal); } catch { /* expected: a caller's listener threw */ }
  });
  // node's execFile ignores `input`; ending stdin here gives the documented behaviour without
  // changing anything for callers that do not pass it.
  if (options.input !== undefined && options.input !== null && child.stdin) {
    try {
      child.stdin.end(options.input);
    } catch {
      /* expected: the child exited before we could write (EPIPE); its result is already on the way */
    }
  }
  return handle;
}

function execFile(file, args, options, callback) {
  const normalized = normalizeArgs(args, options, callback);
  args = normalized.args;
  options = normalized.options;
  callback = normalized.callback;
  // Peel the streaming hook off FIRST, so no native execFile path below can be handed
  // a function option. It is honoured on the brokered path and on the native fallback; the two
  // byte-for-byte pass-throughs below (a non-broker process and an unsupported option) run node's own execFile and
  // give no chunks — documented, not an oversight.
  const streamed = withStreamHook(options);
  options = streamed.options;
  const onChunk = streamed.onChunk;
  // Not a broker process (or the flag is off) -> byte-for-byte node behaviour.
  if (!shouldRoute()) return childProcess.execFile(file, args, options, callback === null ? undefined : callback);
  // An option the broker does not implement is NEVER silently dropped: that call takes node's own
  // execFile. This is a supported pass-through, not the native fallback, so it is
  // deliberately not counted in status().nativeFallback and the broker counts remain honest.
  if (usesUnsupportedOptions(options)) return childProcess.execFile(file, args, options, callback === null ? undefined : callback);

  const handle = createHandle();
  handle.brokered = true;
  brokerClient.start().then(
    () => {
      // The broker is up, but the world may have moved while we waited.
      if (brokerClient === null) {
        runNative(file, args, options, callback, handle, 'broker closed while starting', onChunk);
        return;
      }
      runBrokered(file, args, options, callback, handle, onChunk);
    },
    (error) => runNative(file, args, options, callback, handle, error?.message || String(error), onChunk),
  );
  return handle;
}

// The shell a user-authored command string runs in. POSIX is `/bin/sh` with `['-c', command]`
// (byte-identical to the literal this module used before); win32 is PowerShell `-Command`, both taken
// from the one seam `userCommandInvocation`. `platform` rides on the call options and is STRIPPED
// before they reach child_process, so an unknown key never leaks downstream.
function commandInvocation(command, options) {
  const platform = options && typeof options === 'object' && options.platform ? options.platform : process.platform;
  const invocation = userCommandInvocation(String(command), { platform });
  let forward = options;
  if (forward && typeof forward === 'object' && 'platform' in forward) {
    forward = { ...forward };
    delete forward.platform;
  }
  return { file: invocation.file, args: invocation.args, options: forward };
}

function exec(command, options, callback) {
  const invocation = commandInvocation(command, options);
  return execFile(invocation.file, invocation.args, invocation.options, callback);
}

// The error shape lib/spawn-broker-process.js's errorFields() serialises over IPC. Rebuilt into a
// real Error so a caller of spawnStreaming gets `error.code`/`error.syscall` like node would give.
function errorFromFields(fields) {
  const error = new Error(fields.message || 'spawn failed');
  if (fields.code !== null && fields.code !== undefined) error.code = fields.code;
  if (fields.errno !== null && fields.errno !== undefined) error.errno = fields.errno;
  if (fields.syscall !== null && fields.syscall !== undefined) error.syscall = fields.syscall;
  if (fields.path !== undefined && fields.path !== null) error.path = fields.path;
  return error;
}

// The streaming half of the broker client. `bufferResult: false` tells the
// broker to stream only -- nothing is kept for an IPC result buffer and maxBuffer never kills the
// child (the caller owns its own cap and stops reading onChunk when it has enough). The result
// therefore carries empty stdout/stderr; the launched call's own rows are unchanged.
function runStreamingBrokered(file, args, opts, handle, state, settle) {
  const client = brokerClient;
  const startedAt = performance.now();
  const site = captureSite();
  let requestId = null;
  const request = client.request({
    file,
    args,
    cwd: opts.cwd, // Never the broker's own cwd
    env: opts.env, // Never the broker's own env
    timeout: opts.timeoutMs,
    killSignal: opts.killSignal,
    input: opts.input === undefined ? null : opts.input,
    bufferResult: false,
    onId: (id) => { requestId = id; },
    onSpawned: (pid) => { handle.pid = Number.isFinite(Number(pid)) ? Number(pid) : null; },
    onChunk: opts.onChunk || undefined,
  });
  state.cancel = (signal) => client.cancel(requestId, signal);
  request.then(
    (result) => {
      attribution().noteBrokered({
        file,
        args,
        wallMs: performance.now() - startedAt,
        failed: result.code !== 0 || Boolean(result.signal) || Boolean(result.error),
        site,
      });
      settle(result.code, result.signal, result.error ? errorFromFields(result.error) : null);
    },
    // Broker death (or a send failure) fails this call -- it is never retried silently.
    (error) => {
      attribution().noteBrokered({ file, args, wallMs: performance.now() - startedAt, failed: true, site });
      settle(null, null, error);
    },
  );
}

// Native path: a CLI process, CTM_SPAWN_BROKER=0, or the broker failed to start. A
// detached child (its own process group) so kill() can reach a shell's grandchildren too. `reason`
// is non-null ONLY for the broker-failure case, so the fallback counter matches execFile's exactly.
function runStreamingNative(file, args, opts, handle, state, settle, reason) {
  if (reason !== null && reason !== undefined) noteNativeFallback(reason);
  const spawnOptions = {
    cwd: opts.cwd,
    env: opts.env,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  };
  // Time the synchronous spawn() call (the fork) exactly like runNative does.
  const syncStartedNs = startSyncClock();
  let child;
  try {
    child = childProcess.spawn(file, args, spawnOptions);
  } catch (error) {
    reportNativeSync(undefined, file, args, syncStartedNs);
    settle(null, null, error);
    return;
  }
  reportNativeSync(child, file, args, syncStartedNs);
  handle.pid = Number.isFinite(Number(child.pid)) && Number(child.pid) > 0 ? Number(child.pid) : null;

  // kill() signals the whole GROUP on POSIX (so a spawned grandchild dies too), the child alone on
  // win32 (no negative-pid kill there). A group that already exited is not an error.
  state.cancel = (signal) => {
    const pid = Number(child.pid);
    if (process.platform !== 'win32' && Number.isFinite(pid) && pid > 0) {
      try { process.kill(-pid, signal); return; } catch { /* expected: the group already exited */ }
    }
    try { child.kill(signal); } catch { /* expected: the child already exited */ }
  };

  if (typeof opts.onChunk === 'function') {
    child.stdout?.on('data', (chunk) => opts.onChunk('stdout', chunk));
    child.stderr?.on('data', (chunk) => opts.onChunk('stderr', chunk));
  }
  child.stdout?.on('error', () => { /* expected: our own kill tears the read end down */ });
  child.stderr?.on('error', () => { /* expected: same as stdout */ });
  child.stdin?.on('error', () => { /* expected: EPIPE when the child never reads stdin */ });

  // `input` (or nothing) then EOF: a bare `cat` must not hang waiting on an open stdin.
  try {
    child.stdin?.end(opts.input === undefined || opts.input === null ? undefined : opts.input);
  } catch {
    /* expected: stdin already closed/errored; the child's own exit still resolves done */
  }

  // 'error' (ENOENT/EACCES) is followed by 'close'; settle() guards against a double resolve.
  child.once('error', (error) => settle(null, null, error));
  child.once('close', (code, signal) => settle(code, signal, null));

  if (opts.timeoutMs > 0) {
    state.timer = setTimeout(() => {
      state.cancel(opts.killSignal);
    }, opts.timeoutMs);
  }
}

// A launch that needs live output, a process group, or stdin
// input. Brokered when shouldRoute(); otherwise node:child_process.spawn with the SAME contract
// (A CLI process behaves exactly as it would with node's own spawn). Never throws
// synchronously; a launch failure or a broker death resolves `done` with the error -- never a hang.
function spawnStreaming(file, args, options) {
  const argv = Array.isArray(args) ? args : [];
  const opts = options && typeof options === 'object' ? options : {};
  const resolved = {
    cwd: opts.cwd ?? process.cwd(),
    env: opts.env ?? process.env,
    input: opts.input,
    onChunk: typeof opts.onChunk === 'function' ? opts.onChunk : null,
    timeoutMs: resolveTimeout(opts.timeoutMs),
    killSignal: opts.killSignal || 'SIGTERM',
  };
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const state = { settled: false, cancel: null, timer: null };
  const settle = (code, signal, error) => {
    if (state.settled) return;
    state.settled = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    resolveDone({ code: code ?? null, signal: signal ?? null, error: error ?? null });
  };
  const handle = {
    pid: null,
    kill(signal = 'SIGTERM') {
      if (typeof state.cancel !== 'function') return;
      try {
        state.cancel(signal);
      } catch {
        /* expected: the child or broker exited between the caller's check and the kill */
      }
    },
    done,
  };

  try {
    // No broker in this process (a CLI, or the flag off) -> node's own spawn, unchanged.
    if (!shouldRoute()) {
      runStreamingNative(file, argv, resolved, handle, state, settle, null);
      return handle;
    }
    brokerClient.start().then(
      () => {
        // The broker is up, but the world may have moved while we waited.
        if (brokerClient === null) {
          runStreamingNative(file, argv, resolved, handle, state, settle, 'broker closed while starting');
          return;
        }
        runStreamingBrokered(file, argv, resolved, handle, state, settle);
      },
      (error) => runStreamingNative(file, argv, resolved, handle, state, settle, error?.message || String(error)),
    );
  } catch (error) {
    settle(null, null, error);
  }
  return handle;
}

async function startBroker(options = {}) {
  // With the flag off nothing is forked and every call stays native.
  if (!flagOn()) return;
  if (brokerClient === null) {
    brokerClient = new (SpawnBrokerClient())({ processPath: options.processPath, readyWaitMs: options.readyWaitMs });
    brokerStarted = true;
  }
  await brokerClient.start();
}

async function closeBroker() {
  const client = brokerClient;
  brokerClient = null;
  brokerStarted = false;
  if (client) await client.close();
}

function status() {
  const client = brokerClient ? brokerClient.status() : null;
  return {
    enabled: brokerStarted && flagOn(),
    ready: Boolean(client && client.ready),
    pid: client ? client.pid : 0,
    restarts: client ? client.restarts : 0,
    inFlight: client ? client.inFlight : 0,
    brokered: counters.brokered,
    nativeFallback: counters.nativeFallback,
    exited: client ? client.exited : 0,
    lastError: client ? client.lastError : '',
  };
}

// Test hook: install a client (or detach with null) and reset the per-broker call counters so a
// test can assert on them directly.
function _setBrokerForTest(clientOrNull) {
  brokerClient = clientOrNull || null;
  brokerStarted = Boolean(brokerClient);
  counters.brokered = 0;
  counters.nativeFallback = 0;
  lastNativeFallbackWarnAt = 0;
}

execFile[util.promisify.custom] = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout, stderr) => {
    if (error) {
      if (error.stdout === undefined) error.stdout = stdout;
      if (error.stderr === undefined) error.stderr = stderr;
      reject(error);
      return;
    }
    resolve({ stdout, stderr });
  });
});

exec[util.promisify.custom] = (command, options) => {
  const invocation = commandInvocation(command, options);
  return execFile[util.promisify.custom](invocation.file, invocation.args, invocation.options);
};

module.exports = { execFile, exec, spawnStreaming, startBroker, closeBroker, status, _setBrokerForTest };
