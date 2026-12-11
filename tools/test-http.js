'use strict';

// One connection per request for test HTTP clients. The global fetch (undici) pools keep-alive
// sockets, and a test server closes an idle one on its own keepAliveTimeout (Node's 5 s default).
// Under load a client can reuse a socket at the moment the server closes it, so the request gets
// ECONNRESET with the server alive and silent (observed in repeated deflake runs). With `agent: false`
// every request opens its own connection and sends `Connection: close`, so no idle socket
// exists and no timer on either side can race the request. No retry: a reset is a real failure.
//
// testFetch(url, init) takes fetch's arguments and resolves a WHATWG Response, so a file moves
// over by renaming the call; a streamed body (SSE) stays a stream.

const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');

function headerPairs(headers) {
  if (!headers) return [];
  if (typeof headers.forEach === 'function' && !Array.isArray(headers)) {
    const pairs = [];
    headers.forEach((value, name) => pairs.push([name, value]));
    return pairs;
  }
  return Array.isArray(headers) ? headers : Object.entries(headers);
}

function bodyBuffer(body) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (typeof body === 'string') return Buffer.from(body);
  throw new TypeError(`testFetch: unsupported body type ${Object.prototype.toString.call(body)}`);
}

function testFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const transport = url.protocol === 'https:' ? https : http;
  const method = String(init.method || 'GET').toUpperCase();
  const payload = bodyBuffer(init.body);
  const headers = {};
  for (const [name, value] of headerPairs(init.headers)) headers[name] = value;
  const hasHeader = (name) => Object.keys(headers).some((key) => key.toLowerCase() === name);
  if (payload && !hasHeader('content-length')) headers['Content-Length'] = payload.length;
  if (init.body instanceof URLSearchParams && !hasHeader('content-type')) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
  }
  return new Promise((resolve, reject) => {
    const req = transport.request(url, {
      method,
      headers,
      agent: false,
      signal: init.signal,
      ...(init.tls || {}),
    }, (res) => {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        for (const one of Array.isArray(value) ? value : [value]) responseHeaders.append(name, one);
      }
      const noBody = method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;
      if (noBody) res.resume();
      const response = new Response(noBody ? null : Readable.toWeb(res), {
        status: res.statusCode,
        statusText: res.statusMessage,
        headers: responseHeaders,
      });
      Object.defineProperty(response, 'url', { value: url.href });
      resolve(response);
    });
    req.on('error', (error) => {
      // An abort rejects with the signal's reason, exactly as fetch does, so a caller comparing the two keeps working.
      if (init.signal && init.signal.aborted) { reject(init.signal.reason); return; }
      // REPORT: name the request and the socket error code; the caller's assertion owns the rest.
      reject(new Error(`testFetch ${method} ${url.href}: ${error.code || error.name}: ${error.message}`, { cause: error }));
    });
    req.end(payload || undefined);
  });
}

module.exports = { testFetch };
