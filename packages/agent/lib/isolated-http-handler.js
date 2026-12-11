'use strict';

const { Readable } = require('node:stream');

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

function runIsolatedHttpHandler(handler, payload = {}, { maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(String(payload.body || ''), 'utf8');
    const req = Readable.from(body.length > 0 ? [body] : []);
    req.method = String(payload.method || 'GET').toUpperCase();
    req.headers = payload.headers && typeof payload.headers === 'object' ? payload.headers : {};
    req.url = String(payload.path || '/');

    const headers = {};
    const chunks = [];
    let responseBytes = 0;
    let settled = false;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      if (error) return reject(error);
      const rawBody = Buffer.concat(chunks, responseBytes).toString('utf8');
      // The brain read pool's encodeIpcResult JSON.stringifies this whole
      // envelope again on the IPC boundary, so a string body gets every
      // quote/backslash re-escaped a second time (a bound registry payload
      // just under the cap re-escapes to an envelope over the 1 MiB pool
      // cap). Resolving a parsed JSON body as an object here means it is
      // only JSON-encoded once.
      let body = rawBody;
      if (String(headers['content-type'] || '').startsWith('application/json')) {
        try { body = JSON.parse(rawBody); } catch { /* expected: content-type lied or the handler wrote non-JSON text; keep the raw string */ }
      }
      resolve({
        statusCode: Number(res.statusCode) || 200,
        headers,
        body,
      });
    };
    const append = (chunk, encoding) => {
      if (chunk == null) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding);
      responseBytes += buffer.byteLength;
      if (responseBytes > maxResponseBytes) {
        const error = new Error(`Isolated HTTP response exceeds ${maxResponseBytes} bytes`);
        error.code = 'MEMDA_HTTP_RESPONSE_TOO_LARGE';
        finish(error);
        return;
      }
      chunks.push(buffer);
    };
    const res = {
      statusCode: 200,
      setHeader(name, value) { headers[String(name).toLowerCase()] = value; },
      getHeader(name) { return headers[String(name).toLowerCase()]; },
      writeHead(statusCode, values = {}) {
        this.statusCode = statusCode;
        for (const [name, value] of Object.entries(values)) this.setHeader(name, value);
        return this;
      },
      write(chunk, encoding) { append(chunk, encoding); return !settled; },
      end(chunk, encoding) { append(chunk, encoding); finish(); },
    };

    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch (error) {
      finish(error);
      return;
    }
    Promise.resolve(handler(req, res, url))
      .then((handled) => {
        if (handled === false && !settled) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'route not handled' }));
        }
      })
      .catch(finish);
  });
}

module.exports = { DEFAULT_MAX_RESPONSE_BYTES, runIsolatedHttpHandler };
