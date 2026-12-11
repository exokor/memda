'use strict';

// Codex adapter over the `codex app-server` JSON-RPC stdio protocol. Each call spawns a
// short-lived child, drives the fixed handshake (initialize request, then an
// `initialized` notification, then the one method call), and always kills the child —
// on every path (success, error, timeout).
//
// The newline-delimited-JSON framing here is a deliberate copy of the ~20 lines in
// lib/codex-app-server-client.js's spawnCodexTransport, not a require of that module:
// that module documents itself as UNWIRED (no non-test requirer;
// tests/codex-readiness-flag.test.js enforces it) and this adapter must not become one.
//
// Adapters never throw; callers get a uniform
// { state: 'mirrored'|'unsupported'|'failed', reason, error } outcome.

const { spawn } = require('child_process');
const { normalizeSessionTitle } = require('./session-title-signals');
const { codexHome } = require('./codex-paths');

const DEFAULT_TIMEOUT_MS = 8000;

let pkgVersion = '0.0.0';
try {
  pkgVersion = require('../package.json').version || pkgVersion;
} catch (error) {
  // expected: package.json is always present in this project; fall back to a stub version otherwise
  void error;
}

// F9 (final review): a chatty child's stderr must be drained, not just piped — an unread
// full pipe can block the child on write() and burn the whole request timeout waiting on a
// process that would otherwise have exited/responded. Keep only the last ~2KB (the failure
// diagnostic doesn't need more, and an unbounded buffer would itself be a leak on a truly
// noisy child) and surface it on the transport so `_run` can fold it into a `failed` outcome's
// `error` — a `mirrored`/`unsupported` outcome never needs it.
const STDERR_TAIL_MAX = 2048;

// Same shape as spawnCodexTransport in lib/codex-app-server-client.js: { write(str), onLine(cb), close() }.
function _defaultTransport({ spawnFn = spawn, env } = {}) {
  const child = spawnFn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'], env });
  let buf = '';
  let lineCb = null;
  let spawnError = null;
  let stderrTail = '';
  child.on('error', (err) => { spawnError = err; if (lineCb) lineCb(null, err); });
  if (child.stdout) {
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim() && lineCb) lineCb(line);
      }
    });
  }
  if (child.stderr) {
    child.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_MAX);
    });
  }
  return {
    write: (s) => { try { child.stdin.write(s + '\n'); } catch (error) { void error; /* expected: child may already be closed */ } },
    onLine: (cb) => { lineCb = cb; },
    close: () => { try { child.kill(); } catch (error) { void error; /* expected: child may already be dead */ } },
    get spawnError() { return spawnError; },
    get stderrTail() { return stderrTail; },
  };
}

// Drives one JSON-RPC method call over `transport` through the fixed handshake:
// initialize (request) -> initialized (notification) -> `method`/`params` (request).
// Resolves { ok:true, result } | { ok:false, code, message, timedOut, spawnErrorCode }.
// Always calls transport.close() before resolving, via the caller's finally.
function _driveRequest({ transport, method, params, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };

    timer = setTimeout(() => {
      finish({ ok: false, timedOut: true, message: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    let nextId = 1;
    const initializeId = nextId++;
    let methodId = null;

    transport.onLine((line, spawnErr) => {
      if (spawnErr) {
        const code = spawnErr.code || '';
        finish({ ok: false, spawnErrorCode: code, message: spawnErr.message || String(spawnErr) });
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (error) {
        // expected: non-JSON-RPC output on the wire is a protocol failure, not a crash
        void error;
        finish({ ok: false, message: `non-JSON-RPC line: ${line}` });
        return;
      }
      if (msg.id === initializeId) {
        if (msg.error) {
          finish({ ok: false, code: msg.error.code, message: msg.error.message || 'initialize failed' });
          return;
        }
        transport.write(JSON.stringify({ method: 'initialized', params: {} }));
        methodId = nextId++;
        transport.write(JSON.stringify({ id: methodId, method, params }));
        return;
      }
      if (methodId != null && msg.id === methodId) {
        if (msg.error) {
          finish({ ok: false, code: msg.error.code, message: msg.error.message || 'rpc error' });
          return;
        }
        finish({ ok: true, result: msg.result });
      }
    });

    if (transport.spawnError) {
      finish({ ok: false, spawnErrorCode: transport.spawnError.code || '', message: transport.spawnError.message });
      return;
    }

    transport.write(JSON.stringify({
      id: initializeId,
      method: 'initialize',
      params: { clientInfo: { name: 'ctm', version: pkgVersion } },
    }));
  }).finally(() => {
    transport.close();
  });
}

function _mapOutcome(outcome) {
  if (outcome.ok) return { state: 'mirrored', reason: '', error: '', result: outcome.result };
  if (outcome.code === -32601) {
    return { state: 'unsupported', reason: 'method_not_found', error: outcome.message || '' };
  }
  if (outcome.spawnErrorCode === 'ENOENT') {
    return { state: 'unsupported', reason: 'binary_absent', error: outcome.message || '' };
  }
  if (/unknown thread|not found/i.test(outcome.message || '')) {
    return { state: 'unsupported', reason: 'unknown_thread', error: outcome.message || '' };
  }
  return { state: 'failed', reason: '', error: outcome.message || 'codex app-server request failed' };
}

async function _run({ method, params, timeoutMs, spawnFn, transport }) {
  try {
    // M-a (final review): construct the (possibly-spawning) default transport INSIDE the
    // try — a synchronous throw from spawnFn (e.g. a test double that throws instead of
    // emitting the async 'error' event) must become a `failed` outcome like every other
    // transport-plumbing failure, never an unhandled rejection out of this adapter.
    const env = { ...process.env, CODEX_HOME: codexHome() };
    const activeTransport = transport || _defaultTransport({ spawnFn, env });
    const outcome = await _driveRequest({ transport: activeTransport, method, params, timeoutMs });
    const mapped = _mapOutcome(outcome);
    if (mapped.state === 'failed' && activeTransport.stderrTail) {
      mapped.error = mapped.error ? `${mapped.error} | stderr: ${activeTransport.stderrTail}` : `stderr: ${activeTransport.stderrTail}`;
    }
    return mapped;
  } catch (error) {
    // expected: any unexpected throw from the transport plumbing is a failure outcome, never a throw
    return { state: 'failed', reason: '', error: error.message || String(error) };
  }
}

async function setCodexThreadName({ threadId, name, timeoutMs = DEFAULT_TIMEOUT_MS, spawnFn, transport } = {}) {
  return _run({
    method: 'thread/name/set',
    params: { threadId, name: normalizeSessionTitle(name) },
    timeoutMs,
    spawnFn,
    transport,
  });
}

async function readCodexThreadName({ threadId, timeoutMs = DEFAULT_TIMEOUT_MS, spawnFn, transport } = {}) {
  const outcome = await _run({
    method: 'thread/read',
    params: { threadId, includeTurns: false },
    timeoutMs,
    spawnFn,
    transport,
  });
  if (outcome.state !== 'mirrored') return null;
  const thread = outcome.result && outcome.result.thread;
  if (!thread) return null;
  return { userName: thread.name || '', preview: thread.preview || '' };
}

module.exports = { setCodexThreadName, readCodexThreadName };
