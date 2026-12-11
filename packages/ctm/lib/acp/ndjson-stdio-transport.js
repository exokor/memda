'use strict';

// Newline-delimited JSON (ND-JSON) stdio transport — the ACP primitive.
//
// One JSON object per line over a child process's stdin/stdout. It is deliberately NOT a
// PTY: a PTY echoes input back and rewrites "\n" as "\r\n", which corrupts JSON-RPC
// framing. stdout carries the protocol only; stderr is line-split into `onStderrLine` so
// the caller can keep a bounded diagnostic tail without polluting the protocol stream.
//
// Extracted from lib/codex-app-server-client.js's spawnCodexTransport;
// that function is now a thin
// wrapper over this one so both the Codex app-server client and the ACP client share
// exactly one framing implementation.
//
// Decoding uses StringDecoder('utf8') so a multi-byte character split across two chunks
// is reassembled instead of becoming U+FFFD. A partial trailing line waits for more data.

const { spawn: defaultSpawn } = require('child_process');
const { StringDecoder } = require('string_decoder');

/**
 * @param {object} opts
 * @param {string} opts.command
 * @param {string[]} [opts.args=[]]
 * @param {string} [opts.cwd]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {Function} [opts.spawnFn=require('child_process').spawn]
 * @param {(line: string) => void} [opts.onStderrLine]   // default: no-op; called once per complete stderr line
 * @returns {{ write(json: string): boolean, onLine(cb: (line: string) => void): void,
 *             onExit(cb: (info: {code: number|null, signal: string|null, error?: Error}) => void): void,
 *             endInput(): void, kill(signal?: string): void, pid: number|undefined, _child: object }}
 */
function spawnNdjsonTransport(opts = {}) {
  const {
    command,
    args = [],
    cwd,
    env,
    spawnFn = defaultSpawn,
    onStderrLine = () => {},
  } = opts;

  let child = null;
  let spawnFailure = null;
  try {
    child = spawnFn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], cwd, env });
  } catch (error) {
    // A spawnFn that throws synchronously (rather than emitting 'error') is reported
    // through the same onExit channel, asynchronously so a caller can subscribe first.
    spawnFailure = error;
    child = null;
  }

  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let stdoutBuf = '';
  let stderrBuf = '';
  let lineCb = null;
  const queuedLines = [];
  let exitInfo = null;
  let exitCbs = [];
  let stdinClosed = false;
  let stdinErrored = false;

  function emitLine(line) {
    if (lineCb) lineCb(line);
    else queuedLines.push(line);
  }

  function stripCr(line) {
    return line.endsWith('\r') ? line.slice(0, -1) : line;
  }

  function drainStdout() {
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stripCr(stdoutBuf.slice(0, nl));
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line.trim() === '') continue;
      emitLine(line);
    }
  }

  function drainStderr() {
    let nl;
    while ((nl = stderrBuf.indexOf('\n')) >= 0) {
      const line = stripCr(stderrBuf.slice(0, nl));
      stderrBuf = stderrBuf.slice(nl + 1);
      try {
        onStderrLine(line);
      } catch (error) {
        // expected: a broken stderr observer must never stop the stderr pump.
        void error;
      }
    }
  }

  function fireExit(info) {
    if (exitInfo) return;
    exitInfo = info;
    const cbs = exitCbs;
    exitCbs = [];
    for (const cb of cbs) {
      try {
        cb(info);
      } catch (error) {
        // expected: one exit observer must not prevent the others from running.
        void error;
      }
    }
  }

  if (child) {
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        stdoutBuf += stdoutDecoder.write(chunk);
        drainStdout();
      });
      child.stdout.on('end', () => {
        stdoutBuf += stdoutDecoder.end();
        const tail = stripCr(stdoutBuf);
        stdoutBuf = '';
        if (tail.trim() !== '') emitLine(tail);
      });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        stderrBuf += stderrDecoder.write(chunk);
        drainStderr();
      });
      child.stderr.on('end', () => {
        stderrBuf += stderrDecoder.end();
        const tail = stripCr(stderrBuf);
        stderrBuf = '';
        if (tail.trim() !== '') {
          try {
            onStderrLine(tail);
          } catch (error) {
            // expected: a broken stderr observer must never stop the stderr pump.
            void error;
          }
        }
      });
    }
    // A child that dies mid-write makes stdin emit EPIPE; without a listener that is an
    // uncaught exception that takes the whole process down.
    if (child.stdin && typeof child.stdin.on === 'function') {
      child.stdin.on('error', () => {
        stdinErrored = true;
      });
    }
    // 'close', not 'exit': Node emits 'exit' as soon as the process is gone, while stdout
    // may still hold buffered data — the final response line of the turn (e.g. the
    // session/close reply) would then be delivered after the caller was already told the
    // child died, and the client would reject that request with acp_child_exited even
    // though its answer was in flight. 'close' fires once every stdio stream has closed and
    // carries the same (code, signal). A spawn failure emits 'error' (handled below) and is
    // followed by 'close'; fireExit is idempotent, so the second call is a no-op.
    child.on('close', (code, signal) => {
      fireExit({ code: code == null ? null : code, signal: signal == null ? null : signal });
    });
    child.on('error', (error) => {
      fireExit({ code: null, signal: null, error });
    });
  } else if (spawnFailure) {
    queueMicrotask(() => fireExit({ code: null, signal: null, error: spawnFailure }));
  }

  function write(json) {
    if (!child || !child.stdin || exitInfo || stdinClosed || stdinErrored) return false;
    try {
      return child.stdin.write(`${json}\n`);
    } catch (error) {
      // expected: writing to a child that already exited raises EPIPE; report it as false.
      void error;
      return false;
    }
  }

  function onLine(cb) {
    lineCb = cb;
    while (queuedLines.length) cb(queuedLines.shift());
  }

  function onExit(cb) {
    if (exitInfo) {
      cb(exitInfo);
      return;
    }
    exitCbs.push(cb);
  }

  function endInput() {
    if (!child || !child.stdin || exitInfo || stdinClosed) return;
    stdinClosed = true;
    try {
      child.stdin.end();
    } catch (error) {
      // expected: ending an already-closed stdin is a no-op.
      void error;
    }
  }

  function kill(signal = 'SIGTERM') {
    if (!child || exitInfo || typeof child.kill !== 'function') return;
    try {
      child.kill(signal);
    } catch (error) {
      // expected: a child that already exited cannot be signalled.
      void error;
    }
  }

  return {
    write,
    onLine,
    onExit,
    endInput,
    kill,
    pid: child ? child.pid : undefined,
    _child: child,
  };
}

module.exports = { spawnNdjsonTransport };
