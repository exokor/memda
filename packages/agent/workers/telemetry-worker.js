'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');
const { encodeIpcResult } = require('../lib/ipc-result-codec');
const { installParentDeathWatch } = require('../lib/parent-death');

function status() {
  const memory = process.memoryUsage();
  return {
    pid: process.pid,
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    externalBytes: memory.external,
    memoryInventory: require('../lib/memory-inventory').snapshot(),
  };
}

function serializeError(error) {
  return { code: error.code || 'MEMDA_TELEMETRY_WORKER_FAILED', message: error.message || String(error) };
}

function runRequest(payload, maxResponseBytes) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = payload.method || 'GET';
    req.headers = payload.headers || {};
    req.url = payload.path;
    // The parent sends the TCP peer it observed in its own IPC field (never as a
    // header, so a client cannot forge it). Re-attach it as the request's socket
    // address — a plugin route's per-IP limiter reads it there. Routes that do not
    // carry the field keep the request exactly as before (no req.socket at all).
    if (typeof payload.clientAddress === 'string' && payload.clientAddress) {
      req.socket = { remoteAddress: payload.clientAddress };
    }
    req.destroy = () => {};
    let status = 200;
    let headers = {};
    const body = [];
    let settled = false;
    const done = (chunk = '') => {
      if (settled) return;
      if (chunk) body.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const output = Buffer.concat(body);
      if (output.length > maxResponseBytes) {
        reject(Object.assign(new Error('Telemetry response exceeds 4 MiB'), {
          code: 'MEMDA_TELEMETRY_RESPONSE_TOO_LARGE',
        }));
      } else {
        settled = true;
        resolve({ status, headers, body: output.toString('utf8') });
      }
    };
    // Headers set before writeHead (a plugin route's CORS reflection, plugin-routes.js) merge
    // into the written set the way node:http does; writeHead's own values win.
    const pending = {};
    const res = {
      headersSent: false,
      setHeader(name, value) { pending[String(name).toLowerCase()] = value; },
      getHeader(name) { return pending[String(name).toLowerCase()]; },
      removeHeader(name) { delete pending[String(name).toLowerCase()]; },
      writeHead(nextStatus, nextHeaders = {}) { status = nextStatus; headers = { ...pending, ...nextHeaders }; this.headersSent = true; },
      write(chunk) { if (chunk) body.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
      end: done,
    };
    const url = new URL(payload.path, 'http://127.0.0.1');
    // routeMemdaApi, not the frozen handleMemdaApi: the /api/plugins/* dispatch moved into that
    // wrapper, so a plugin route handed over the IPC boundary (a plugin's `/views` route)
    // fell through handleMemdaApi's `/api/memda` table to its 'Not found' 404.
    const handled = require('../api-memda').routeMemdaApi(req, res, url);
    if (handled === false) return reject(new Error('Telemetry route was not handled'));
    setImmediate(() => {
      const input = payload.body ? Buffer.from(payload.body, 'base64') : null;
      if (input?.length) req.emit('data', input);
      req.emit('end');
    });
  });
}

let chain = Promise.resolve();
process.on('message', message => {
  if (message?.type !== 'request') return;
  chain = chain.then(async () => {
    const startedAt = performance.now();
    try {
      const response = await runRequest(message.payload || {}, Number(message.maxResponseBytes) || 4 * 1024 * 1024);
      const encoded = encodeIpcResult(response, {
        maxBytes: Number(message.maxResponseBytes) || 4 * 1024 * 1024,
        metrics: { handlerMs: performance.now() - startedAt },
      });
      if (encoded.overLimit) {
        const error = new Error('Telemetry response exceeds IPC result limit');
        error.code = 'MEMDA_TELEMETRY_RESPONSE_TOO_LARGE';
        process.send?.({ type: 'response', requestId: message.requestId, error: serializeError(error), metrics: encoded.metrics, status: status() });
      } else {
        process.send?.({
          type: 'response', requestId: message.requestId,
          encodedResult: encoded.encodedResult, metrics: encoded.metrics, status: status(),
        });
      }
    } catch (error) {
      process.send?.({
        type: 'response', requestId: message.requestId, error: serializeError(error),
        metrics: { handlerMs: performance.now() - startedAt, resultBytes: 0 }, status: status(),
      });
    }
  });
});
// The worker is the ONLY process that may open telemetry.db, so a
// plugin route whose data lives there runs HERE — the daemon hands the request
// over the IPC boundary and this process dispatches it
// through the same api-memda.js route table. Plugins are therefore loaded in the
// worker too, before `ready` (so a request can never arrive before its routes are
// registered). Honors MEMDA_NO_PLUGINS like every other load site.
require('@memda/shared/plugin-host').loadPlugins({ host: 'memda' });

// Telemetry worker holds no DB handle, so parent-death shutdown has nothing
// to release beyond exiting the process (disconnect + ppid backstop).
installParentDeathWatch({ label: 'telemetry-worker' });
process.send?.({ type: 'ready', status: status() });
