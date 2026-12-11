'use strict';
const S = require('../state');
const http = require('node:http');
const crypto = require('node:crypto');
const SESSION_ID = 'm-1';
const BOX_ID = 'box-instance-wp2';
const BOX_NAME = 'Box A';



// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function stop(server) {
  if (!server || !server.listening) return Promise.resolve();
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** The deadline timer is INJECTED and only ever fired by hand — no real time passes in this file. */
function timerHarness() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    pending: () => [...timers.values()].map((t) => t.ms),
    fireAll: () => {
      for (const [id, timer] of [...timers.entries()]) { timers.delete(id); timer.fn(); }
    },
  };
}

/** A stub box: real server on port 0, its handler receives (req, res, state). */
async function startBox(handler) {
  const state = { requests: 0, errors: [] };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    try {
      handler(req, res, state);
    } catch (error) {
      state.errors.push(error);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('box handler threw');
    }
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}`, state };
}

/**
 * A real hub-side http server whose handler is exactly the production dispatch shape: derive the session id
 * from the path, call the hook, and (only when the hook declined) run a stand-in LOCAL handler.
 * `implementation` is the stand-in local handler; a `local_handler` body proves it ran.
 */
async function startHub(depsFor, implementation = localImplementation) {
  const seen = { calls: 0, flowingBefore: [], flowingAfter: [], results: [], errors: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.calls += 1;
    seen.flowingBefore.push(req.readableFlowing);
    const match = /^\/api\/sessions\/([^/]+)\//.exec(url.pathname);
    const sessionId = match ? decodeURIComponent(match[1]) : '';
    Promise.resolve()
      .then(() => S.forward.maybeForwardSessionRequest(req, res, url, sessionId, depsFor()))
      .then((handled) => {
        seen.results.push(handled);
        seen.flowingAfter.push(req.readableFlowing);
        if (handled) return;
        implementation(req, res, url);
      })
      .catch((error) => {
        seen.errors.push(error);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'hook_threw', error: String(error && error.message) }));
      });
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}`, seen };
}

function localImplementation(req, res) {
  const body = JSON.stringify({ ok: false, code: 'local_handler' });
  res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function callHub(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body === null ? undefined : body);
  });
}

function jsonOf(response) {
  return JSON.parse(response.body.toString('utf8'));
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function collectBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function replyJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...extraHeaders });
  res.end(body);
}

/**
 * The deps a hub test injects: fake catalog + fake credential + injected timers, and a fetch that
 * records every call (defaulting to the real one, so the socket traffic is real). Tests that assert
 * "fetch is never called" pass a `fetchImpl` that throws.
 */
function hubDeps({ machine, mirror = S.MIRROR, fetchImpl, peerHeaders = S.PEER_HEADERS, timers = timerHarness(), env = {} } = {}) {
  const fetchCalls = [];
  const inner = fetchImpl || ((...args) => globalThis.fetch(...args));
  const recording = (...args) => { fetchCalls.push(args); return inner(...args); };
  return {
    timers,
    fetchCalls,
    deps: {
      catalog: {
        getMirrorSessionMachine: (sessionId) => (sessionId === SESSION_ID ? mirror : null),
        machineRowForMirror: () => machine,
      },
      buildPeerControlHeaders: () => peerHeaders,
      fetchImpl: recording,
      env,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    },
  };
}

/** A fetch that must never run: it records nothing and rejects with a loud message. */
function forbiddenFetch() {
  return () => Promise.reject(new Error('fetch must not be called'));
}

function reachableMachine(url) {
  return { instanceId: BOX_ID, displayName: BOX_NAME, url, health: 'reachable', enabled: true };
}

// ---------------------------------------------------------------------------------------------
// The three SINGULAR `/api/session/<id>/...` terminal-history GETs a hub forwards for a box-owned
// (mirror) session, through the `serveMirrorOrLocal` dispatch helper lib/api/sessions.js now uses.
// ---------------------------------------------------------------------------------------------

/** A real hub-side http server whose handler is exactly lib/api/sessions.js's new dispatch shape. */
async function startServeHub(depsFor, implementation = localImplementation) {
  const seen = { calls: 0, localCalls: 0, results: [], errors: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.calls += 1;
    const match = /^\/api\/session\/([^/]+)\//.exec(url.pathname);
    const encodedId = match ? match[1] : '';
    const runLocal = (r, s, u, id) => { seen.localCalls += 1; return implementation(r, s, u, id); };
    Promise.resolve()
      .then(() => S.forward.serveMirrorOrLocal(req, res, url, encodedId, runLocal, depsFor()))
      .then((handled) => { seen.results.push(handled); })
      .catch((error) => {
        seen.errors.push(error);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'hook_threw', error: String(error && error.message) }));
      });
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}`, seen };
}

// ---------------------------------------------------------------------------------------------
// POST /api/sessions/workers/retire — the sidebar's "Clear N finished". Unlike the
// per-session forwards above, the ids arrive in the BODY, so lib/api/sessions.js hands the parsed
// body to the REAL catalog's `forwardWorkersRetireRequest`, which classifies every id in the mirror
// union and dials the ONE machine that owns them all.
// ---------------------------------------------------------------------------------------------

/**
 * The catalog's own injected peers, in the production wiring shape: `localSession`/`localMirror` feed
 * getMirrorSessionMachine, `registry.listMachines` is the machine registry snapshot, `proxy` is the
 * REAL HTTP forwarder and `fetchImpl` records every dial.
 */
function retireDeps({ machines = [], mirrorOwner = new Map(), localIds = new Set() } = {}) {
  const fetchCalls = [];
  return {
    fetchCalls,
    deps: {
      localSession: (id) => (localIds.has(id) ? { id } : null),
      localMirror: (id) => (mirrorOwner.has(id) ? { machineInstanceId: mirrorOwner.get(id) } : null),
      registry: { listMachines: () => ({ machines }) },
      proxy: S.machineProxy,
      buildPeerControlHeaders: () => S.PEER_HEADERS,
      env: {},
      fetchImpl: (...args) => { fetchCalls.push(args); return globalThis.fetch(...args); },
    },
  };
}

/** lib/api/sessions.js's handleWorkersRetire dispatch shape, on top of the real catalog forwarder. */
async function startRetireHub(deps, implementation = localImplementation) {
  const seen = { calls: 0, results: [], errors: [] };
  const server = http.createServer((req, res) => {
    seen.calls += 1;
    const url = new URL(req.url, 'http://127.0.0.1');
    collectBody(req)
      .then(async (raw) => {
        let body = {};
        try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; }
        catch { body = null; }
        return S.catalog.forwardWorkersRetireRequest(req, res, body, deps);
      })
      .then((handled) => {
        seen.results.push(handled);
        if (!handled) implementation(req, res, url);
      })
      .catch((error) => {
        seen.errors.push(error);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'hook_threw', error: String(error && error.message) }));
      });
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}`, seen };
}

// The session image store, driven
// through lib/api/session-images.js's own dispatch — serveMirrorOrLocal with a recording local stand-in.
async function startImageHub(depsFor, localCalls) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const encoded = (/^\/api\/sessions\/([^/]+)\/images/.exec(url.pathname) || [])[1] || '';
    const runLocal = () => { localCalls.push(url.pathname); replyJson(res, 500, { ok: false, code: 'local_handler' }); };
    Promise.resolve().then(() => S.forward.serveMirrorOrLocal(req, res, url, encoded, runLocal, depsFor()))
      .catch((error) => { if (!res.headersSent) replyJson(res, 500, { ok: false, code: 'hook_threw', error: String(error && error.message) }); });
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}` };
}
exports.listen = listen;
exports.stop = stop;
exports.deferred = deferred;
exports.timerHarness = timerHarness;
exports.startBox = startBox;
exports.startHub = startHub;
exports.localImplementation = localImplementation;
exports.callHub = callHub;
exports.jsonOf = jsonOf;
exports.sha256 = sha256;
exports.collectBody = collectBody;
exports.replyJson = replyJson;
exports.hubDeps = hubDeps;
exports.forbiddenFetch = forbiddenFetch;
exports.reachableMachine = reachableMachine;
exports.startServeHub = startServeHub;
exports.retireDeps = retireDeps;
exports.startRetireHub = startRetireHub;
exports.startImageHub = startImageHub;
