'use strict';

const http = require('http');
const { createErrorSink } = require('./error-sink');
const { causalHeadersForRequest, recordInboundCausalEvent } = require('./memda-causal-headers');
const { createJsonRequest } = require('./memda-json-request');
const { strFlag } = require('./env-flags');
const { agentPortFor } = require('./memda-port');
const { PROXY_HOP_HEADER, refuseSelfProxy, guardJsonRequest } = require('./memda-self-proxy-guard');
const { hasProxyForwardingMarkers, isLoopbackRequest } = require('@memda/shared/request-provenance');
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');

const errorSink = createErrorSink({ name: 'memda-client' });

// Both names go through lib/env-flags.js (tools/flag-lint.js's ONE sanctioned reader for
// this flag family): the OSS export renames the MEMDA_-prefixed name, so a raw
// `process.env` read here would be a second, unbaselined reader in the exported tree.
function getPort() {
  // Never CTM's own port (lib/memda-port.js): it would turn every agent request into a request to
  // this CTM, whose agent routes call this port again — an unbounded self-request loop.
  return agentPortFor(Number(strFlag('MEMDA_PORT') || '3457'), Number(strFlag('CTM_PORT') || '3456'));
}
function getToken() {
  return strFlag('MEMDA_API_TOKEN', '');
}

// The request/response mechanics live in lib/memda-json-request.js; this module stays the
// owner of the port/token/causal-header SOURCES (its getPort/getToken are the defaults the factory
// closes over), so every existing caller keeps the exact behavior it had — including the OPTIONAL
// additive `maxResponseBytes` cap (omit it: unbounded read, as before).
const requestJson = guardJsonRequest(createJsonRequest({ getPort, getToken, causalHeadersForRequest }), getPort);

const requestSse = guardJsonRequest(requestSseUnguarded, getPort);
function requestSseUnguarded(pathname, {
  method = 'GET',
  body = null,
  port = getPort(),
  headers = {},
  token = getToken(),
  signal = null,
  onEvent = () => {},
  onParseError = null,
  idleTimeoutMs = 75_000,
  maxEvents = 256,
  // Per-frame memory guard, NOT a turn-failure signal: bounds how much raw
  // bytes a single `data: ... \n\n` frame may occupy before we refuse to hold
  // it in memory. Legitimately large payloads are chunked by the writer
  // (packages/agent/http/chat-api.js createSseSender) into multiple frames under this
  // cap; an oversized frame here just means "drop this block and keep
  // reading" (see MEMDA_SSE_FRAME_TOO_LARGE below) — it must never abort the
  // whole turn, since the orchestrator on the other end keeps running
  // regardless of what this reader does with its output.
  maxRawBytes = undefined,
  maxChunkAssemblyBytes = undefined,
} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const events = [];
    let buffer = '';
    let settled = false;
    let resRef = null;
    let idleTimer = null;
    const diagnostics = { eventsDropped: 0, rawBytesDropped: 0, parseErrors: 0, framesDropped: 0 };
    const eventLimit = Math.max(1, Number(maxEvents) || 256);
    const rawLimit = Math.max(
      256,
      Number(maxRawBytes) || Number(process.env.CTM_MEMDA_SSE_MAX_FRAME_BYTES) || 1024 * 1024,
    );
    // Reassembly buffer for `chunk` frames (see createSseSender in
    // packages/agent/http/chat-api.js). Independent cap from rawLimit since a fully
    // reassembled message is expected to exceed the per-frame guard.
    const chunkAssemblyLimit = Math.max(
      rawLimit,
      Number(maxChunkAssemblyBytes) || 64 * 1024 * 1024,
    );
    const chunkAssemblies = new Map(); // id -> { total, parts: Map(seq, string), bytes }
    // The per-assembly byte cap above bounds ONE message. It does not bound how
    // many assemblies can be in flight, so a writer emitting many distinct ids
    // (buggy, rolled-back, or hostile) could grow this Map without limit and
    // reintroduce exactly the memory exhaustion `rawLimit` exists to prevent —
    // the bound has to sit on the aggregate too, not only on each part.
    // `total` is likewise a wire-supplied loop bound: the completion path walks
    // 0..total, so an absurd value is a CPU sink even with zero bytes attached.
    const MAX_CONCURRENT_CHUNK_ASSEMBLIES = 8;
    const MAX_CHUNK_PARTS = 8192;
    const chunkAssemblyBytesTotal = () => {
      let sum = 0;
      for (const a of chunkAssemblies.values()) sum += a.bytes;
      return sum;
    };
    const idleLimit = Math.max(0, Number(idleTimeoutMs) || 0);
    const clearIdleTimer = () => {
      if (!idleTimer) return;
      clearTimeout(idleTimer);
      idleTimer = null;
    };
    const armIdleTimer = () => {
      clearIdleTimer();
      if (!idleLimit || settled) return;
      idleTimer = setTimeout(() => {
        const error = new Error(`Memda SSE stream was idle for ${idleLimit}ms`);
        error.code = 'MEMDA_SSE_IDLE';
        fail(error);
      }, idleLimit);
      idleTimer.unref?.();
    };
    const rememberEvent = (event) => {
      events.push(event);
      if (events.length <= eventLimit) return;
      const dropped = events.length - eventLimit;
      events.splice(0, dropped);
      diagnostics.eventsDropped += dropped;
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearIdleTimer();
      try { if (resRef && !resRef.destroyed) resRef.destroy(); } catch {}
      try { if (!req.destroyed) req.destroy(); } catch {}
      const isCancelled = signal?.aborted || err?.message === 'Cancelled';
      const rejection = isCancelled ? new Error('Cancelled') : err;
      // Preserve what the stream had already accumulated — a genuine failure
      // partway through a turn should not discard the successful prefix the
      // caller could otherwise report or recover from.
      try {
        rejection.events = events;
        rejection.diagnostics = diagnostics;
      } catch (_e) { /* expected: rejection may be a non-extensible/frozen error */ }
      reject(rejection);
    };
    const succeed = (response) => {
      if (settled) return;
      settled = true;
      clearIdleTimer();
      resolve(response);
    };
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: {
        Accept: 'text/event-stream',
        ...(payload ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        } : {}),
        ...(token ? {
          authorization: `Bearer ${token}`,
          // Same direct-caller proof as requestJson: this is a token-holder call, not a proxied one.
          [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof(token),
        } : {}),
        ...headers, ...causalHeadersForRequest(pathname),
      },
    }, (res) => {
      resRef = res;
      armIdleTimer();
      res.on('error', fail);

      // Drop a frame that trips the memory guard WITHOUT killing the stream.
      // A transport-side size cap is our own policy (SSE itself has no frame
      // limit) — losing one block must degrade, not abort a turn that the
      // Memda orchestrator keeps running on the other end regardless.
      const dropOversizedFrame = (bytes, consumedBytes) => {
        diagnostics.framesDropped += 1;
        diagnostics.rawBytesDropped += consumedBytes;
        const diagnostic = { type: 'frame_dropped', code: 'MEMDA_SSE_FRAME_TOO_LARGE', bytes };
        rememberEvent(diagnostic);
        errorSink.report('sse:frame-dropped', new Error(`Memda SSE frame exceeded ${rawLimit} bytes`), {
          pathname: String(pathname || '').slice(0, 160),
          bytes,
        });
        try { onEvent(diagnostic); } catch (err) { fail(err); return false; }
        return true;
      };

      // Reassemble a `chunk` frame emitted by the writer's chunking (see
      // createSseSender in packages/agent/http/chat-api.js). Frames for the same
      // logical event share `id` and arrive in `seq` order; once all `total`
      // parts are in, concatenate and parse ONCE, then dispatch as if it had
      // arrived as a single frame. An incomplete/inconsistent sequence is
      // dropped cleanly rather than propagated as a parse error.
      const handleChunkFrame = (chunkEvent) => {
        const { id, seq, total, payload } = chunkEvent || {};
        // Every one of these is wire-supplied. `total` bounds a loop and `seq`
        // indexes the parts map, so both must be integers in range before use —
        // a fractional or negative seq would never satisfy the completion walk
        // and would strand the assembly for the life of the stream.
        if (typeof payload !== 'string'
          || !Number.isInteger(total) || total < 1 || total > MAX_CHUNK_PARTS
          || !Number.isInteger(seq) || seq < 0 || seq >= total) {
          diagnostics.parseErrors += 1;
          return true;
        }
        let assembly = chunkAssemblies.get(id);
        if (!assembly && chunkAssemblies.size >= MAX_CONCURRENT_CHUNK_ASSEMBLIES) {
          // Too many interleaved messages in flight — evict the oldest (Map
          // preserves insertion order) rather than growing without bound.
          const oldest = chunkAssemblies.keys().next().value;
          chunkAssemblies.delete(oldest);
          diagnostics.framesDropped += 1;
        }
        if (assembly && assembly.total !== total) {
          // Inconsistent framing for a reused id — drop the stale assembly
          // rather than risk stitching mismatched parts together.
          diagnostics.framesDropped += 1;
          chunkAssemblies.delete(id);
          assembly = null;
        }
        if (!assembly) {
          assembly = { total, parts: new Map(), bytes: 0 };
          chunkAssemblies.set(id, assembly);
        }
        assembly.bytes += Buffer.byteLength(payload);
        // Bound this message AND the aggregate: several assemblies each under
        // the per-message cap must not add up past it.
        if (assembly.bytes > chunkAssemblyLimit || chunkAssemblyBytesTotal() > chunkAssemblyLimit) {
          const dropped = assembly.bytes;
          chunkAssemblies.delete(id);
          return dropOversizedFrame(dropped, dropped);
        }
        assembly.parts.set(seq, payload);
        if (assembly.parts.size < assembly.total) return true;
        chunkAssemblies.delete(id);
        let full = '';
        for (let i = 0; i < assembly.total; i += 1) {
          const part = assembly.parts.get(i);
          if (typeof part !== 'string') {
            // A sequence number is missing (dropped/out-of-order past our
            // bound) — drop the whole assembly cleanly instead of parsing
            // a corrupt concatenation.
            diagnostics.framesDropped += 1;
            return true;
          }
          full += part;
        }
        try {
          const event = JSON.parse(full);
          recordInboundCausalEvent(event); rememberEvent(event);
          try { onEvent(event); } catch (err) { fail(err); return false; }
        } catch (err) {
          diagnostics.parseErrors += 1;
          errorSink.report('sse:chunk-parse-error', err, {
            pathname: String(pathname || '').slice(0, 160),
            bytes: Buffer.byteLength(full),
          });
        }
        return true;
      };

      const processFrame = (frame) => {
        if (settled) return false;
        const dataLines = frame.split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());
        if (!dataLines.length) return true;
        const data = dataLines.join('\n');
        try {
          const event = JSON.parse(data);
          if (event && event.type === 'chunk') {
            return handleChunkFrame(event);
          }
          recordInboundCausalEvent(event); rememberEvent(event);
          try { onEvent(event); } catch (err) { fail(err); return false; }
        } catch (err) {
          const diagnostic = {
            type: 'parse_error',
            raw: data.slice(0, 1024),
            error: err.message,
          };
          diagnostics.parseErrors += 1;
          rememberEvent(diagnostic);
          errorSink.report('sse:parse-error', err, {
            pathname: String(pathname || '').slice(0, 160),
            bytes: Buffer.byteLength(data),
          });
          try { onParseError?.(diagnostic); } catch (callbackError) {
            errorSink.report('sse:parse-error-callback', callbackError);
          }
        }
        return true;
      };

      res.on('data', (chunk) => {
        if (settled) return;
        armIdleTimer();
        const text = chunk.toString();
        buffer += text;
        let delimiter = /\r?\n\r?\n/.exec(buffer);
        while (delimiter) {
          const frame = buffer.slice(0, delimiter.index);
          const consumedBytes = Buffer.byteLength(frame) + Buffer.byteLength(delimiter[0]);
          buffer = buffer.slice(delimiter.index + delimiter[0].length);
          if (Buffer.byteLength(frame) > rawLimit) {
            if (!dropOversizedFrame(Buffer.byteLength(frame), consumedBytes)) return;
            delimiter = /\r?\n\r?\n/.exec(buffer);
            continue;
          }
          diagnostics.rawBytesDropped += consumedBytes;
          if (!processFrame(frame)) break;
          delimiter = /\r?\n\r?\n/.exec(buffer);
        }
        if (!settled && Buffer.byteLength(buffer) > rawLimit) {
          // An unterminated (no `\n\n` yet) fragment has itself grown past
          // the guard. We cannot know its frame boundary, so we cannot
          // recover a partial parse — drop the accumulated fragment and keep
          // reading; a well-formed frame arriving later is unaffected.
          const bytes = Buffer.byteLength(buffer);
          buffer = '';
          dropOversizedFrame(bytes, bytes);
        }
      });
      res.on('end', () => {
        if (settled) return;
        if (buffer.trim() && !processFrame(buffer)) return;
        succeed({
          status: res.statusCode || 0,
          headers: res.headers,
          body: buffer,
          events,
          diagnostics,
        });
      });
    });
    req.on('error', fail);
    if (signal) {
      if (signal.aborted) req.destroy(new Error('Cancelled'));
      else signal.addEventListener('abort', () => req.destroy(new Error('Cancelled')), { once: true });
    }
    if (payload) req.write(payload);
    req.end();
    armIdleTimer();
  });
}

// Strip request headers that belong to the CTM<->browser session and must not
// leak into Memda's request context. The CTM `Authorization` token would
// otherwise show up verbatim in any Memda middleware that inspects headers
// (logs, audit, future per-request quotas, etc.). Cookies follow the same rule.
function _sanitizeHeaders(headers) {
  const out = { ...headers };
  delete out.authorization;
  delete out.Authorization;
  delete out.cookie;
  delete out.Cookie;
  // The internal-caller proof is computed by the DIRECT caller and must never be relayed: a copy
  // that arrived from the browser/host side would otherwise be forwarded verbatim and defeat the
  // proof's whole purpose (an inbound copy proves nothing about OUR token). proxyHttp never adds
  // one — only requestJson/requestSse, which hold the token, do.
  delete out[INTERNAL_CALLER_PROOF_HEADER];
  delete out['X-Internal-Caller-Proof'];
  return out;
}

function _truncate(value, max = 500) {
  const text = String(value || '');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function _buildUnavailablePayload(err, context = null) {
  const status = context && typeof context === 'object' ? context : {};
  const nativeDependency = status.nativeDependency || status.native_dependency || null;
  const lastStartError = status.lastStartError || status.last_start_error || null;
  const statusError = status.error || lastStartError?.message || (nativeDependency && nativeDependency.ok === false ? nativeDependency.message : null);
  const reason = statusError || err.message || String(err);
  const code = err && err.code === 'CTM_MEMDA_UPSTREAM_TIMEOUT'
    ? err.code
    : status.code
    || lastStartError?.code
    || (nativeDependency && nativeDependency.ok === false ? nativeDependency.code : null)
    || 'memda_unavailable';
  return {
    ok: false,
    code,
    error: `Memda unavailable: ${_truncate(reason)}`,
    memda: {
      running: !!status.running,
      pid: status.pid || null,
      pid_source: status.pidSource || status.pid_source || null,
      stale_pid: status.stalePid || status.stale_pid || null,
      code,
      error: _truncate(reason),
      native_dependency: nativeDependency || null,
      last_start_error: lastStartError || null,
    },
  };
}

function _proxyTimeoutMs(value) {
  const configured = value === undefined ? process.env.CTM_MEMDA_PROXY_TIMEOUT_MS : value;
  if (configured === '0' || configured === 0) return 0;
  const parsed = Number(configured);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 8000;
}

function _isStreamingProxyRequest(req, pathname) {
  const accept = String(req.headers?.accept || '').toLowerCase();
  if (accept.includes('text/event-stream')) return true;
  let url;
  try { url = new URL(pathname || req.url || '/', 'http://127.0.0.1'); } catch { return false; }
  if (url.searchParams.get('stream') === '1') return true;
  return url.pathname === '/api/memda/gws/accounts/stream'
    || url.pathname === '/api/memda/provider/ollama-setup'
    || /^\/api\/memda\/coding\/progress\//.test(url.pathname)
    || /^\/api\/memda\/eval\/stream\//.test(url.pathname);
}

function _proxyTimeoutForRequest(req, pathname, configuredTimeoutMs) {
  if (_isStreamingProxyRequest(req, pathname)) return 0;
  if (configuredTimeoutMs !== undefined) return _proxyTimeoutMs(configuredTimeoutMs);
  let url;
  try { url = new URL(pathname || req.url || '/', 'http://127.0.0.1'); } catch {
    return _proxyTimeoutMs();
  }
  if (String(req.method || '').toUpperCase() === 'POST'
      && /^\/api\/memda\/skills\/[^/]+\/run$/.test(url.pathname)) {
    return _proxyTimeoutMs(process.env.CTM_MEMDA_SKILL_RUN_PROXY_TIMEOUT_MS || 300000);
  }
  return _proxyTimeoutMs();
}

// The upstream hop always comes from 127.0.0.1, so a caller CTM did not prove on-box would reach
// Memda looking local. Memda's loopback-only leaves (stored-key provider feed and export, sync
// v2, population read, local-only plugin routes) trust exactly that. Stamp a forwarding marker for
// such a caller; Memda's isLoopbackRequest then refuses it. Bearer auth is unaffected: the
// upstream request still carries CTM's own token. Must run on the INBOUND request (its socket and
// its own Host), before the Host rewrite below.
function _markRemoteCaller(req, upstreamHeaders) {
  if (isLoopbackRequest(req)) return;
  if (hasProxyForwardingMarkers({ headers: upstreamHeaders })) return;
  upstreamHeaders['x-forwarded-for'] = String(req?.socket?.remoteAddress || '').trim() || 'unknown';
}

function proxyHttp(req, res, {
  pathname,
  port = getPort(),
  token = getToken(),
  unavailableContext = null,
  timeoutMs,
} = {}) {
  if (refuseSelfProxy(req, res, port)) return Promise.resolve(true); // 508, never dialed
  return new Promise((resolve) => {
    const upstreamHeaders = _sanitizeHeaders(req.headers);
    _markRemoteCaller(req, upstreamHeaders);
    upstreamHeaders.host = `127.0.0.1:${port}`;
    upstreamHeaders[PROXY_HOP_HEADER] = '1';
    if (token) upstreamHeaders.authorization = `Bearer ${token}`;
    let responseStarted = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(true);
    };

    const upstream = http.request({
      host: '127.0.0.1',
      port,
      path: pathname || req.url,
      method: req.method,
      headers: upstreamHeaders,
    }, (upstreamRes) => {
      responseStarted = true;
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
      upstreamRes.on('end', finish);
    });
    const effectiveTimeoutMs = _proxyTimeoutForRequest(req, pathname, timeoutMs);
    if (effectiveTimeoutMs > 0 && typeof upstream.setTimeout === 'function') {
      upstream.setTimeout(effectiveTimeoutMs, () => {
        const timeoutError = new Error(`Memda upstream timed out after ${effectiveTimeoutMs}ms`);
        timeoutError.code = 'CTM_MEMDA_UPSTREAM_TIMEOUT';
        upstream.destroy(timeoutError);
      });
    }
    upstream.on('error', (err) => {
      if (responseStarted || res.headersSent || res.writableEnded || res.destroyed) {
        if (err?.code === 'CTM_MEMDA_UPSTREAM_TIMEOUT' && !res.writableEnded && !res.destroyed) {
          res.destroy(err);
        }
        finish();
        return;
      }
      Promise.resolve()
        .then(() => (typeof unavailableContext === 'function' ? unavailableContext(err) : unavailableContext))
        .catch(() => null)
        .then((context) => {
          if (res.headersSent || res.writableEnded || res.destroyed) {
            finish();
            return;
          }
          const body = JSON.stringify(_buildUnavailablePayload(err, context));
          const statusCode = err?.code === 'CTM_MEMDA_UPSTREAM_TIMEOUT' ? 504 : 502;
          res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
          finish();
        });
    });
    req.pipe(upstream);
  });
}

module.exports = {
  getPort,
  getToken,
  proxyHttp,
  requestJson,
  requestSse,
  _sanitizeHeaders,
  _buildUnavailablePayload,
  _isStreamingProxyRequest,
  _proxyTimeoutForRequest,
};
