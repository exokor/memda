'use strict';

const path = require('node:path');
const { fork } = require('node:child_process');
const { decodeIpcResult } = require('./ipc-result-codec');
const { strFlag } = require('./env-flags');

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_PENDING = 8;
const DEFAULT_STARTUP_TIMEOUT_MS = 30 * 1000;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// The TCP peer, as THIS process sees it — a transport fact, never a header. Only
// the parent can observe it (the worker's own socket is a pipe), so it is carried
// to the worker in its own IPC field and re-attached there as
// req.socket.remoteAddress. Absent/blank is passed through as '' so the worker
// can leave the request exactly as it was before this feature.
function readClientAddress(req) {
  const address = req && req.socket ? req.socket.remoteAddress : undefined;
  return typeof address === 'string' ? address : '';
}

// The headers every proxied request carries across the IPC hop. A caller may
// append more (options.forwardHeaders) but never remove these: they are what the
// telemetry handlers have always read.
const BASE_FORWARD_HEADERS = Object.freeze(['content-type', 'x-forwarded-for', 'x-real-ip', 'origin']);

class TelemetryProcessClient {
  constructor(options = {}) {
    this.workerPath = options.workerPath || path.join(__dirname, '..', 'workers', 'telemetry-worker.js');
    this.env = options.env || process.env;
    this.startupTimeoutMs = Math.max(100, Number(
      options.startupTimeoutMs ?? this.env.MEMDA_TELEMETRY_START_TIMEOUT_MS,
    ) || DEFAULT_STARTUP_TIMEOUT_MS);
    this.child = null;
    this.startPromise = null;
    this.nextId = 1;
    this.pending = new Map();
    this.idleTimer = null;
    this.status = { ready: false, pid: null, pendingClientRequests: 0, lastSerialization: null };
  }

  async start() {
    if (this.child?.connected) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolve, reject) => {
      const childEnv = {
        ...this.env,
        MEMDA_PROCESS_ROLE: 'memda-telemetry-process',
        MEMDA_BRAIN_OPEN: 'readonly',
      };
      delete childEnv.CTM_PROCESS_ROLE;
      const child = fork(this.workerPath, [], {
        cwd: path.join(__dirname, '..'),
        env: childEnv,
        execArgv: ['--max-old-space-size=256'],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json',
      });
      this.child = child;
      let startupSettled = false;
      let startupTimer = null;
      const fail = error => {
        if (startupSettled) return;
        startupSettled = true;
        if (startupTimer) clearTimeout(startupTimer);
        if (this.child === child) this.child = null;
        this.startPromise = null;
        this.status = { ...this.status, ready: false, pid: null, lastErrorCode: error?.code || 'MEMDA_TELEMETRY_START_FAILED' };
        try { child.kill('SIGKILL'); } catch {}
        reject(error);
        this._failAll(error, child);
      };
      const handleFailure = (error) => {
        if (!startupSettled) return fail(error);
        if (this.child !== child) {
          // This child was retired (or replaced) before its late 'exit'
          // arrived. `this.child`/`startPromise`/`status` now describe its
          // SUCCESSOR, so this failure must leave them untouched — reading the
          // successor's `status.ready` here is what used to clear a live child's
          // state and reject the successor's in-flight requests. It still settles
          // the requests that were actually sent to THIS child, so a retire never
          // orphans one.
          this._failAll(error, child);
          return;
        }
        this.child = null;
        this.startPromise = null;
        this.status = { ...this.status, ready: false, pid: null, lastErrorCode: error.code || 'MEMDA_TELEMETRY_PROCESS_EXITED' };
        this._failAll(error, child);
      };
      child.once('error', handleFailure);
      child.once('exit', (code, signal) => handleFailure(codedError(
        'MEMDA_TELEMETRY_PROCESS_EXITED',
        `Telemetry process exited (${code ?? signal ?? 'unknown'})`,
      )));
      child.on('message', message => {
        if (message?.type === 'ready') {
          if (startupSettled) return;
          startupSettled = true;
          if (startupTimer) clearTimeout(startupTimer);
          this.status = { ...this.status, ...(message.status || {}), ready: true, pid: child.pid || null, lastErrorCode: '' };
          this.startPromise = null;
          resolve();
          return;
        }
        if (message?.type !== 'response') return;
        const pending = this.pending.get(message.requestId);
        if (!pending) return;
        this.pending.delete(message.requestId);
        this.status = {
          ...this.status,
          ...(message.status || {}),
          pendingClientRequests: this.pending.size,
          pid: child.pid || null,
        };
        clearTimeout(pending.timer);
        if (message.error) pending.reject(codedError(message.error.code, message.error.message));
        else {
          try {
            const decoded = decodeIpcResult(message, { maxBytes: MAX_RESPONSE_BYTES });
            this.status.lastSerialization = decoded.metrics;
            pending.resolve(decoded.result);
          } catch (error) {
            pending.reject(codedError('MEMDA_TELEMETRY_RESPONSE_TOO_LARGE', error.message));
          }
        }
        if (!this.pending.size) this._armIdle();
      });
      startupTimer = setTimeout(() => fail(codedError(
        'MEMDA_TELEMETRY_START_TIMEOUT',
        `Telemetry process did not become ready within ${this.startupTimeoutMs}ms`,
      )), this.startupTimeoutMs);
      startupTimer.unref?.();
    });
    return this.startPromise;
  }

  async request(payload) {
    if (this.pending.size >= MAX_PENDING) {
      throw codedError('MEMDA_TELEMETRY_QUEUE_FULL', 'Telemetry process queue is full');
    }
    const requestBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (requestBytes > MAX_REQUEST_BYTES) {
      throw codedError('MEMDA_TELEMETRY_REQUEST_TOO_LARGE', 'Telemetry request exceeds 2 MiB');
    }
    await this.start();
    const requestId = this.nextId++;
    // The entry remembers the child it is actually sent on. The map is
    // SHARED across a retire, so a child that dies late must be able to settle
    // exactly its own entries — never its successor's in-flight requests.
    const child = this.child;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(codedError('MEMDA_TELEMETRY_TIMEOUT', 'Telemetry process request timed out'));
        this._retire();
      }, 60000);
      timer.unref?.();
      this.pending.set(requestId, { resolve, reject, timer, child });
      this.status.pendingClientRequests = this.pending.size;
      try {
        child.send({ type: 'request', requestId, payload, maxResponseBytes: MAX_RESPONSE_BYTES }, (error) => {
          if (!error) return;
          const pending = this.pending.get(requestId);
          if (!pending) return;
          this.pending.delete(requestId);
          clearTimeout(pending.timer);
          this.status.pendingClientRequests = this.pending.size;
          pending.reject(error);
        });
      } catch (error) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        this.status.pendingClientRequests = this.pending.size;
        reject(error);
      }
    });
  }

  // Proxy one HTTP request into the isolated telemetry process. The transport is
  // generic; a caller tunes it per route through options:
  //   maxRequestBytes      — the pre-IPC body cap (default 2 MiB).
  //   forwardHeaders       — EXTRA header names to forward on top of
  //                          BASE_FORWARD_HEADERS (never a replacement).
  //   forwardClientAddress — carry the observed TCP peer in the IPC payload's
  //                          `clientAddress` field (re-attached in the worker).
  //   refuse(res, status, code) — write a route-specific sanitized refusal; code is
//                          one of 'payload_too_large' (413), 'invalid_payload' (400)
//                          or 'unavailable' (503, the hop failed),
  //                          instead of the generic telemetry body. When given,
  //                          an over-cap body is refused the same way (no
  //                          req.destroy()); the caller owns Connection handling.
  // With no options the behavior is exactly the historical telemetry proxy:
  // 2 MiB cap, the four base headers, and the same error bodies.
  proxy(req, res, url, options = {}) {
    const maxRequestBytes = Number.isInteger(options.maxRequestBytes) && options.maxRequestBytes > 0
      ? options.maxRequestBytes
      : MAX_REQUEST_BYTES;
    const extraHeaders = Array.isArray(options.forwardHeaders) ? options.forwardHeaders : [];
    const forwardClientAddress = options.forwardClientAddress === true;
    const refuse = typeof options.refuse === 'function' ? options.refuse : null;

    const forwardedHeaders = {};
    for (const name of [...BASE_FORWARD_HEADERS, ...extraHeaders]) {
      forwardedHeaders[name] = req.headers[name];
    }

    const chunks = [];
    let bytes = 0;
    let rejected = false;
    let started = false;
    const finish = async () => {
      if (rejected || started) return;
      started = true;
      try {
        const response = await this.request({
          method: req.method,
          path: `${url.pathname}${url.search}`,
          headers: forwardedHeaders,
          ...(forwardClientAddress ? { clientAddress: readClientAddress(req) } : {}),
          body: chunks.length ? Buffer.concat(chunks).toString('base64') : '',
        });
        res.writeHead(response.status || 200, response.headers || {});
        res.end(response.body || '');
      } catch (error) {
        if (refuse) {
          // A transport/queue/timeout failure is a route-specific generic refusal
          // — never the internal error code or message.
          refuse(res, 503, 'unavailable');
          return;
        }
        const status = error.code === 'MEMDA_TELEMETRY_REQUEST_TOO_LARGE' ? 413 : 503;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message, code: error.code, retry_after_ms: 500 }));
      }
    };
    req.on('data', chunk => {
      if (rejected) return;
      bytes += chunk.length;
      if (bytes > maxRequestBytes) {
        rejected = true;
        if (refuse) {
          // Over-cap body on a caller-owned route: the refusal is written and the
          // connection is ended by the protocol, NEVER by destroying the socket
          // out from under the response. `req.destroy()` here raced the JSON
          // write — a client on a real connection could see a TCP reset instead
          // of the complete document. The caller's `refuse` sets Connection:
          // close where it needs it; the `rejected` flag above already stops
          // every further chunk from being buffered.
          refuse(res, 413, 'payload_too_large');
          return;
        }
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Telemetry request exceeds 2 MiB' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', finish);
    req.on('error', error => {
      if (rejected) return;
      rejected = true;
      if (refuse) {
        // An aborted upload is a client problem: the route's malformed-payload
        // answer, with no detail about the transport failure.
        refuse(res, 400, 'invalid_payload');
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    });
    if (req.method === 'GET' || req.method === 'HEAD') queueMicrotask(finish);
    return true;
  }

  _armIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this._retire(), 5 * 60 * 1000);
    this.idleTimer.unref?.();
  }

  _retire() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const child = this.child;
    this.child = null;
    this.status = { ...this.status, ready: false, pid: null };
    this.startPromise = null;
    if (child) {
      try { child.kill('SIGTERM'); } catch {}
    }
  }

  // `child` narrows the settle to the entries that were sent on that
  // child, so a retired child's failure settles its own requests and leaves its
  // successor's alone. Omitting it settles every entry (the original behaviour,
  // for a caller with no child at hand).
  _failAll(error, child = null) {
    for (const [requestId, pending] of this.pending) {
      if (child && pending.child !== child) continue;
      this.pending.delete(requestId);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.status.pendingClientRequests = this.pending.size;
  }

  getStatus() {
    return { ...this.status, pendingClientRequests: this.pending.size };
  }

  async close() {
    this._retire();
  }
}

let shared = null;
function getTelemetryProcessClient() {
  if (!shared) shared = new TelemetryProcessClient();
  return shared;
}

// The generic hand-off seam for any route that must run its database work in the
// isolated telemetry process (the ONLY process allowed to open telemetry.db).
// Returns false when THIS process is not the daemon — the caller then handles the
// request itself, in the worker, with its injected `getTelemetryDb`. Returns true
// once the proxy has claimed the request in the daemon role; the response is
// written asynchronously.
function handOffToTelemetryProcess(req, res, url, options) {
  if (strFlag('MEMDA_PROCESS_ROLE', '') !== 'memda-daemon') return false;
  getTelemetryProcessClient().proxy(req, res, url, options);
  return true;
}

module.exports = {
  TelemetryProcessClient,
  getTelemetryProcessClient,
  handOffToTelemetryProcess,
};
