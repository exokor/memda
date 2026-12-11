'use strict';

// The owner-routing hook, integration half.
//
// Hermetic by construction: a REAL `http.createServer` stub box on port 0 (so bytes, headers and
// connection failures are observed on a real socket) and a real hub-side http server on port 0 whose
// handler is exactly api-reviews.js's dispatch shape — call the hook, and run a stand-in LOCAL handler
// ONLY when the hook declined. Nothing here loads db.js / server.js / api-reviews.js, no fixed port is
// bound and no `setTimeout` is used for synchronisation (the deadline timer is injected and fired by
// hand).
//
//   A remote 'forward' GET reaches the stub with the same pathname, token/machine stripped, the
//          peer Authorization from the injected buildPeerControlHeaders, and no inbound cookie.
//   A closed box → 503 + Retry-After: 2 + code machine_unreachable, and the local handler is
//          never called (spy).
//   POST reveal remote → 409 review_remote_unsupported; POST sources?machine=<box> → 400
//          review_route_not_forwardable.
//   A local request resolves false and the local handler sees `req.readableFlowing === null`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const review = require('../lib/review-owner-route');
const { resourceCsp } = require('../lib/file-preview');
const remoteScopes = require('../lib/review-remote-scopes');

const LOCAL_ID = 'hub-instance-1';
const BOX_ID = 'box-instance-1';
const BOX_NAME = 'Laptop A';
const MIRROR_ID = 'm-1';
const PEER_HEADERS = Object.freeze({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' });
const MIRROR = Object.freeze({ machineInstanceId: BOX_ID, machineName: BOX_NAME, health: 'reachable', source: 'catalog', at: 0 });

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

/** The deadline timer is INJECTED and only ever fired by hand — no real time passes in this file. */
function timerHarness() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    pending: () => [...timers.values()].map((t) => t.ms),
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
 * A real hub-side http server whose handler is exactly api-reviews.js's dispatch shape: call the
 * hook first, and run `implementation` (the stand-in LOCAL handler) only when the hook declined.
 */
async function startHub(depsFor, implementation = localImplementation) {
  const seen = { calls: 0, localCalls: 0, flowingBefore: [], flowingAfter: [], results: [], errors: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.calls += 1;
    seen.flowingBefore.push(req.readableFlowing);
    Promise.resolve()
      .then(() => review.maybeForwardReviewRequest(req, res, url, depsFor()))
      .then((handled) => {
        seen.results.push(handled);
        seen.flowingAfter.push(req.readableFlowing);
        if (handled) return;
        seen.localCalls += 1;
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

/** A fetch that must never run: it rejects with a loud message. */
function forbiddenFetch() {
  return () => Promise.reject(new Error('fetch must not be called'));
}

function reachableMachine(url) {
  return { instanceId: BOX_ID, displayName: BOX_NAME, url, health: 'reachable', enabled: true };
}

/**
 * The deps a hub test injects: fake catalog + fake identity + fake credential + injected timers, and a
 * fetch that records every call (defaulting to the real one, so the socket traffic is real).
 */
function hubDeps({ machine, mirror = MIRROR, fetchImpl, peerHeaders = PEER_HEADERS, timers = timerHarness(), env = {} } = {}) {
  const fetchCalls = [];
  const inner = fetchImpl || ((...args) => globalThis.fetch(...args));
  const recording = (...args) => { fetchCalls.push(args); return inner(...args); };
  return {
    timers,
    fetchCalls,
    deps: {
      localInstanceId: LOCAL_ID,
      catalog: {
        getMirrorSessionMachine: (sessionId) => (sessionId === MIRROR_ID ? mirror : null),
        findMachine: (instanceId) => (machine && machine.instanceId === instanceId ? machine : null),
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

// ---------------------------------------------------------------------------------------------
// A remote forward reaches the box with the peer credential and a stripped query
// ---------------------------------------------------------------------------------------------

test('a remote GET /api/reviews/document is streamed to the owning box with token/machine stripped and no cookie', async () => {
  const payload = Buffer.from(JSON.stringify({ document: { path: '/x/doc.md', headings: [] } }));
  const box = await startBox((req, res, state) => {
    state.url = req.url;
    state.method = req.method;
    state.headers = req.headers;
    collectBody(req).then((body) => {
      state.body = body;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(payload.length) });
      res.end(payload);
    });
  });
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine(box.url), timers });
  const hub = await startHub(() => wire.deps);
  try {
    const query = 'path=%2Fx%2Fdoc.md&sessionId=m-1&token=HUBTOKEN&machine=' + BOX_ID;
    const response = await callHub(`${hub.url}/api/reviews/document?${query}`, {
      headers: { Authorization: 'Bearer hub-device-token', Cookie: 'ctm_token=HUBTOKEN' },
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.length, payload.length);
    assert.deepEqual(jsonOf(response), { document: { path: '/x/doc.md', headings: [] } });

    // The hook answered; the local handler never ran.
    assert.deepEqual(hub.seen.results, [true]);
    assert.equal(hub.seen.localCalls, 0, 'the local review handler must never run for a remote target');

    const boxUrl = new URL(box.state.url, 'http://box');
    assert.equal(box.state.requests, 1);
    assert.equal(box.state.method, 'GET');
    assert.equal(boxUrl.pathname, '/api/reviews/document', 'the same pathname crosses');
    assert.equal(boxUrl.searchParams.get('path'), '/x/doc.md');
    assert.equal(boxUrl.searchParams.get('sessionId'), MIRROR_ID, 'the session id crosses');
    assert.equal(boxUrl.searchParams.has('token'), false, 'the hub device token is stripped');
    assert.equal(boxUrl.searchParams.has('machine'), false, 'the machine param belongs to the first hop');
    assert.equal(box.state.body.length, 0, 'a GET carries no body upstream');
    assert.equal(box.state.headers.authorization, PEER_HEADERS.Authorization, 'the peer bearer is the only authorization');
    assert.equal(box.state.headers['x-ctm-sync-peer'], PEER_HEADERS['X-CTM-Sync-Peer']);
    assert.notEqual(box.state.headers.authorization, 'Bearer hub-device-token');
    assert.equal(box.state.headers.cookie, undefined, 'the hub cookie must never be forwarded');

    assert.equal(wire.fetchCalls.length, 1);
    assert.equal(`${new URL(String(wire.fetchCalls[0][0])).origin}`, box.url);
    assert.deepEqual(timers.pending(), [], 'the deadline timer is cleared once the response started');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

test('a remote forward is resolved from the MIRROR sessionId alone (no machine param)', async () => {
  const box = await startBox((req, res, state) => {
    state.url = req.url;
    replyJson(res, 200, { ok: true, via: 'session' });
  });
  const wire = hubDeps({ machine: reachableMachine(box.url) });
  const hub = await startHub(() => wire.deps);
  try {
    const response = await callHub(`${hub.url}/api/reviews/tracked-projects?sessionId=${MIRROR_ID}&token=HUBTOKEN`);
    assert.equal(response.status, 200);
    assert.deepEqual(jsonOf(response), { ok: true, via: 'session' });
    assert.deepEqual(hub.seen.results, [true]);
    assert.equal(hub.seen.localCalls, 0);
    const boxUrl = new URL(box.state.url, 'http://box');
    assert.equal(boxUrl.pathname, '/api/reviews/tracked-projects');
    assert.equal(boxUrl.searchParams.has('token'), false);
    assert.equal(wire.fetchCalls.length, 1);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// A closed box is refused, and the local handler is never called
// ---------------------------------------------------------------------------------------------

test('a closed box is refused 503 machine_unreachable + Retry-After: 2, and the local handler never runs', async () => {
  const box = await startBox((req, res) => replyJson(res, 200, { ok: true }));
  const deadUrl = box.url;
  await stop(box.server); // nothing is listening on that port any more: a real ECONNREFUSED
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine(deadUrl), timers });
  const boom = () => { throw new Error('the local review handler must never run for a remote target'); };
  const hub = await startHub(() => wire.deps, boom);
  try {
    const response = await callHub(`${hub.url}/api/reviews/document?path=%2Fx.md&sessionId=${MIRROR_ID}&machine=${BOX_ID}&token=T`);
    assert.equal(response.status, 503);
    const body = jsonOf(response);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.machine, BOX_ID);
    assert.equal(body.machineName, BOX_NAME);
    assert.match(body.error, /is unreachable/);
    assert.equal(response.headers['retry-after'], '2');
    assert.equal(response.headers['content-type'], 'application/json');
    assert.deepEqual(hub.seen.results, [true], 'the request was answered here, not by a local handler');
    assert.equal(hub.seen.localCalls, 0);
    assert.deepEqual(timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
  }
});

test("a machine whose registry row is unusable (health 'unreachable') is refused without dialling", async () => {
  const box = await startBox((req, res) => replyJson(res, 200, { ok: true }));
  const timers = timerHarness();
  const machine = { ...reachableMachine(box.url), health: 'unreachable' };
  const wire = hubDeps({ machine, timers, fetchImpl: forbiddenFetch() });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run'); });
  try {
    const response = await callHub(`${hub.url}/api/reviews/document?path=%2Fx.md&machine=${BOX_ID}`);
    assert.equal(response.status, 503);
    assert.equal(jsonOf(response).code, 'machine_unreachable');
    assert.equal(jsonOf(response).detail, 'machine_unreachable');
    assert.equal(response.headers['retry-after'], '2');
    assert.equal(wire.fetchCalls.length, 0, 'a down box must not be dialled');
    assert.equal(box.state.requests, 0);
    assert.equal(hub.seen.localCalls, 0);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

test('a mirror whose registry row is gone is refused 503 machine_row_unavailable, never answered locally', async () => {
  const timers = timerHarness();
  const wire = hubDeps({ machine: null, timers, fetchImpl: forbiddenFetch() });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run'); });
  try {
    const response = await callHub(`${hub.url}/api/reviews/document?path=%2Fx.md&sessionId=${MIRROR_ID}`);
    assert.equal(response.status, 503);
    assert.equal(jsonOf(response).code, 'machine_unreachable');
    assert.equal(jsonOf(response).detail, 'machine_row_unavailable');
    assert.equal(wire.fetchCalls.length, 0);
    assert.equal(hub.seen.localCalls, 0);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
  }
});

test('a missing peer credential is refused 503 machine_unreachable with a peer_credential_missing detail', async () => {
  const box = await startBox((req, res) => replyJson(res, 200, { ok: true }));
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine(box.url), timers, fetchImpl: forbiddenFetch() });
  const hub = await startHub(() => ({ ...wire.deps, buildPeerControlHeaders: () => null }), () => { throw new Error('no local'); });
  try {
    const response = await callHub(`${hub.url}/api/reviews/document?path=%2Fx.md&machine=${BOX_ID}`);
    assert.equal(response.status, 503);
    assert.equal(jsonOf(response).code, 'machine_unreachable');
    assert.equal(jsonOf(response).detail, 'peer_credential_missing');
    assert.equal(response.headers['retry-after'], '2');
    assert.equal(wire.fetchCalls.length, 0);
    assert.equal(box.state.requests, 0);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// Reveal is refused-remote, sources is local-only
// ---------------------------------------------------------------------------------------------

test('POST /api/reviews/reveal for a remote target → 409 review_remote_unsupported', async () => {
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine('http://127.0.0.1:1'), timers, fetchImpl: forbiddenFetch() });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run'); });
  try {
    const response = await callHub(`${hub.url}/api/reviews/reveal?machine=${BOX_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ project: '/p', path: 'a.md' })),
    });
    assert.equal(response.status, 409);
    assert.deepEqual(jsonOf(response), { ok: false, code: 'review_remote_unsupported', machine: BOX_ID });
    assert.deepEqual(hub.seen.results, [true]);
    assert.equal(wire.fetchCalls.length, 0, 'reveal is refused, never dialled');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
  }
});

test('POST /api/reviews/sources?machine=<box> → 400 review_route_not_forwardable', async () => {
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine('http://127.0.0.1:1'), timers, fetchImpl: forbiddenFetch() });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run'); });
  try {
    const response = await callHub(`${hub.url}/api/reviews/sources?machine=${BOX_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ addRoot: '/p' })),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(jsonOf(response), { ok: false, code: 'review_route_not_forwardable', machine: BOX_ID });
    assert.deepEqual(hub.seen.results, [true]);
    assert.equal(wire.fetchCalls.length, 0, 'a local-only key is refused, never dialled');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
  }
});

test('POST /api/reviews/sources with no machine is LOCAL — the hook declines and the handler runs', async () => {
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine('http://127.0.0.1:1'), timers, fetchImpl: forbiddenFetch() });
  const hub = await startHub(() => wire.deps);
  try {
    const response = await callHub(`${hub.url}/api/reviews/sources`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ addRoot: '/p' })),
    });
    assert.equal(response.status, 404);
    assert.equal(jsonOf(response).code, 'local_handler', 'the local handler owns the local-only key');
    assert.deepEqual(hub.seen.results, [false]);
    assert.equal(wire.fetchCalls.length, 0);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
  }
});

// ---------------------------------------------------------------------------------------------
// The preview split: the box mints the scope, the hub renders the shell and owns CSP
// ---------------------------------------------------------------------------------------------

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** The BOX's own CSP for a resource under the scope it minted — it must never reach the browser. */
function boxResourceCsp(scopeId) {
  return `default-src 'none'; style-src 'unsafe-inline' http://box.test/api/reviews/file-preview-resource/${scopeId}/; sandbox allow-same-origin`;
}

/** A stub box that answers BOTH halves of the split: the plan route and the scoped resources. */
function splitBox(scopeId, resources) {
  return startBox((req, res, state) => {
    const url = new URL(req.url, 'http://box.test');
    state.log = state.log || [];
    state.log.push({ method: req.method, pathname: url.pathname, search: url.search, headers: req.headers });
    if (url.pathname === '/api/reviews/file-preview-scope') {
      state.planCalled = true;
      if (state.planReply) {
        res.writeHead(state.planReply.status, { 'Content-Type': state.planReply.contentType });
        res.end(state.planReply.body);
        return;
      }
      replyJson(res, 200, state.plan || {
        kind: 'shell',
        scope: { id: scopeId, relPath: 'docs/report.html' },
        identity: {
          path: '/box/project/docs/report.html', relativePath: 'docs/report.html',
          root: '/box/project', projectRoot: '/box/project', matchKind: 'own-root',
          provenance: 'requested-checkout', worktree: '/box/project', branch: 'main',
        },
      });
      return;
    }
    const entry = resources.find((row) => url.pathname === row.pathname);
    if (!entry) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"status":"not-found"}'); return; }
    // The box's OWN security headers: none of them may be the policy the browser ends up with.
    res.writeHead(200, {
      'Content-Type': entry.type,
      'Content-Length': String(entry.body.length),
      'Content-Security-Policy': boxResourceCsp(scopeId),
      'Cache-Control': 'public, max-age=999',
      'Referrer-Policy': 'unsafe-url',
      'X-Content-Type-Options': 'sniff-it',
      'Set-Cookie': 'box_only=1',
    });
    res.end(entry.body);
  });
}

test('a remote preview renders the HUB shell — CSP frame-src is the hub Host, the iframe is the box-minted scope', async () => {
  const SCOPE_ID = 'a'.repeat(32);
  const box = await splitBox(SCOPE_ID, []);
  const wire = hubDeps({ machine: reachableMachine(box.url) });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run for a remote hub-shell key'); });
  remoteScopes.clear();
  try {
    const response = await callHub(
      `${hub.url}/api/reviews/file-preview?project=%2Fp&path=docs%2Freport.html&sessionId=${MIRROR_ID}&token=T&machine=${BOX_ID}`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    // The CSP names the HUB's own Host — the origin the browser actually reached.
    const namespace = `http://127.0.0.1:${hub.port}/api/reviews/file-preview-resource/${SCOPE_ID}/`;
    assert.equal(response.headers['content-security-policy'],
      `default-src 'none'; style-src 'unsafe-inline'; frame-src ${namespace}; script-src 'nonce-${SCOPE_ID}'; `
      + "connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-same-origin allow-scripts");
    const body = response.body.toString('utf8');
    assert.ok(body.includes(`src="/api/reviews/file-preview-resource/${SCOPE_ID}/docs/report.html"`), 'the iframe uses the path-only scope prefix');
    assert.ok(!body.includes(box.url), 'the box origin never appears in the shell');
    // The local handler never ran, and the shell came from the box's plan, not from local disk.
    assert.equal(hub.seen.localCalls, 0);
    assert.deepEqual(hub.seen.results, [true]);
    assert.deepEqual(hub.seen.errors, []);
    // The ONE hub→box call: the plan route, with the peer credential and the first hop's knobs stripped.
    assert.equal(box.state.requests, 1);
    const planCall = box.state.log[0];
    assert.equal(planCall.method, 'GET');
    assert.equal(planCall.pathname, '/api/reviews/file-preview-scope');
    assert.equal(planCall.search, '?project=%2Fp&path=docs%2Freport.html&sessionId=m-1');
    assert.equal(planCall.headers.authorization, PEER_HEADERS.Authorization);
    assert.equal(planCall.headers['x-ctm-sync-peer'], PEER_HEADERS['X-CTM-Sync-Peer']);
    // The scope the box minted is remembered against that box, so the iframe can be routed back.
    assert.deepEqual(remoteScopes.lookup(SCOPE_ID), { machineInstanceId: BOX_ID });
    assert.deepEqual(wire.timers.pending(), [], 'the plan deadline timer is cleared');
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

test('resources under a remote scope arrive byte-identical under the HUB CSP — the box CSP never crosses', async () => {
  const SCOPE_ID = 'b'.repeat(32);
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x01, 0x02, 0x03]);
  const CSS = Buffer.from('.hero{background:url(images/chart.png) no-repeat}');
  const box = await splitBox(SCOPE_ID, [
    { pathname: `/api/reviews/file-preview-resource/${SCOPE_ID}/docs/images/chart.png`, type: 'image/png', body: PNG },
    { pathname: `/api/reviews/file-preview-resource/${SCOPE_ID}/styles/main.css`, type: 'text/css; charset=utf-8', body: CSS },
  ]);
  const wire = hubDeps({ machine: reachableMachine(box.url) });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run for a remote scope'); });
  // The shell recorded it; here the map is seeded directly so this test is about the bytes.
  remoteScopes.clear();
  assert.equal(remoteScopes.record(SCOPE_ID, BOX_ID), true);
  const namespace = `http://127.0.0.1:${hub.port}/api/reviews/file-preview-resource/${SCOPE_ID}/`;
  try {
    const png = await callHub(`${hub.url}/api/reviews/file-preview-resource/${SCOPE_ID}/docs/images/chart.png?token=T&machine=${BOX_ID}`);
    assert.equal(png.status, 200);
    assert.equal(png.headers['content-type'], 'image/png');
    assert.equal(png.headers['content-length'], String(PNG.length));
    assert.equal(sha256(png.body), sha256(PNG), 'the bytes cross untouched');
    assert.equal(png.headers['content-security-policy'], resourceCsp(namespace), 'the HUB namespace is the policy in force');
    assert.notEqual(png.headers['content-security-policy'], boxResourceCsp(SCOPE_ID));
    assert.ok(!png.headers['content-security-policy'].includes('box.test'), 'the box CSP value is not present');
    assert.equal(png.headers['cache-control'], 'no-store');
    assert.equal(png.headers['x-content-type-options'], 'nosniff');
    assert.equal(png.headers['referrer-policy'], 'no-referrer');
    assert.equal(png.headers['set-cookie'], undefined, 'the box sets nothing on the hub origin');
    assert.equal(hub.seen.localCalls, 0);

    const css = await callHub(`${hub.url}/api/reviews/file-preview-resource/${SCOPE_ID}/styles/main.css`);
    assert.equal(css.status, 200);
    assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
    assert.equal(sha256(css.body), sha256(CSS));
    assert.equal(css.headers['content-security-policy'], resourceCsp(namespace));

    // Both requests were dialled to the box on the path-only prefix, with the peer credential.
    assert.deepEqual(box.state.log.map((row) => row.pathname), [
      `/api/reviews/file-preview-resource/${SCOPE_ID}/docs/images/chart.png`,
      `/api/reviews/file-preview-resource/${SCOPE_ID}/styles/main.css`,
    ]);
    assert.equal(box.state.log[0].search, '', 'token/machine belong to the first hop only');
    assert.equal(box.state.log[0].headers.authorization, PEER_HEADERS.Authorization);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// An unknown scope id is the LOCAL handler's answer; nothing is dialled
// ---------------------------------------------------------------------------------------------

test('an unknown scope id falls through to the local handler and dials no machine', async () => {
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine('http://127.0.0.1:1'), timers, fetchImpl: forbiddenFetch() });
  const hub = await startHub(() => wire.deps);
  const unknownId = '0'.repeat(32);
  remoteScopes.clear();
  try {
    const response = await callHub(`${hub.url}/api/reviews/file-preview-resource/${unknownId}/style.css?machine=${BOX_ID}`);
    assert.equal(response.status, 404);
    assert.equal(jsonOf(response).code, 'local_handler');
    assert.deepEqual(hub.seen.results, [false], 'the hub-local resource reader answers');
    assert.equal(hub.seen.localCalls, 1);
    assert.equal(wire.fetchCalls.length, 0, 'no scope map entry means no machine is dialled');
    assert.deepEqual(wire.timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
  }
});

// ---------------------------------------------------------------------------------------------
// A remote 'resolution' plan renders chooser links that route the next click back to the box
// ---------------------------------------------------------------------------------------------

test('a remote ambiguous plan renders chooser links carrying machine=<box>', async () => {
  const box = await splitBox('c'.repeat(32), []);
  box.state.plan = {
    kind: 'resolution',
    status: 409,
    project: '/box/project',
    requestedPath: 'guide.html',
    result: {
      status: 'ambiguous',
      searchedScopes: ['/box'],
      complete: true,
      candidates: [
        { canonicalPath: '/box/project/docs/guide.html', relativePath: 'docs/guide.html', root: '/box/project', relPath: 'docs/guide.html', branch: 'main', matchKind: 'basename' },
        { canonicalPath: '/box/project/more/guide.html', relativePath: 'more/guide.html', root: '/box/project', relPath: 'more/guide.html', branch: '', matchKind: 'basename' },
      ],
    },
  };
  const wire = hubDeps({ machine: reachableMachine(box.url) });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run for a remote hub-shell key'); });
  remoteScopes.clear();
  try {
    const response = await callHub(`${hub.url}/api/reviews/file-preview?project=%2Fbox%2Fproject&path=guide.html&sessionId=${MIRROR_ID}`);
    assert.equal(response.status, 409);
    assert.equal(response.headers['content-type'], 'text/html; charset=utf-8');
    const body = response.body.toString('utf8');
    // Every link the chooser renders names the box, so the next click is routed back to it.
    assert.ok(body.includes(`project=%2Fbox%2Fproject&amp;path=docs%2Fguide.html&amp;machine=${BOX_ID}`), body);
    assert.ok(body.includes(`project=%2Fbox%2Fproject&amp;path=more%2Fguide.html&amp;machine=${BOX_ID}`), body);
    assert.ok(body.includes(`/api/reviews/file-preview?project=%2Fbox%2Fproject&amp;path=guide.html&amp;machine=${BOX_ID}`), 'the retry link too');
    assert.equal((body.match(/machine=/g) || []).length, 3);
    assert.equal(hub.seen.localCalls, 0);
    assert.equal(box.state.log[0].pathname, '/api/reviews/file-preview-scope');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});


test('a non-200 NON-JSON plan answer from the box is never relayed to the hub origin — 503 invalid_plan', async () => {
  const box = await splitBox('d'.repeat(32), []);
  box.state.planReply = { status: 500, contentType: 'text/html; charset=utf-8', body: '<script>alert(1)</script>' };
  const wire = hubDeps({ machine: reachableMachine(box.url) });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run for a remote hub-shell key'); });
  remoteScopes.clear();
  try {
    const response = await callHub(`${hub.url}/api/reviews/file-preview?project=%2Fbox%2Fproject&path=x.html&sessionId=${MIRROR_ID}`);
    assert.equal(response.status, 503);
    assert.match(String(response.headers['content-type']), /^application\/json/);
    const body = JSON.parse(response.body.toString('utf8'));
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.detail, 'invalid_plan');
    assert.ok(!response.body.toString('utf8').includes('<script>'), 'box HTML never reaches the hub origin');
    assert.equal(hub.seen.localCalls, 0);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

test('a non-200 JSON plan answer (the box\'s own refusal) is relayed verbatim', async () => {
  const box = await splitBox('e'.repeat(32), []);
  box.state.planReply = { status: 403, contentType: 'application/json', body: '{"status":"denied","reason":"Invalid project path"}' };
  const wire = hubDeps({ machine: reachableMachine(box.url) });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run for a remote hub-shell key'); });
  remoteScopes.clear();
  try {
    const response = await callHub(`${hub.url}/api/reviews/file-preview?project=%2Fbox%2Fproject&path=x.html&sessionId=${MIRROR_ID}`);
    assert.equal(response.status, 403);
    assert.deepEqual(JSON.parse(response.body.toString('utf8')), { status: 'denied', reason: 'Invalid project path' });
    assert.equal(hub.seen.localCalls, 0);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

test('planPreview: a resolve failure keeps the original error as a non-enumerable cause (local reviewRouteError), never on the wire', async () => {
  const { planPreview } = require('../lib/file-preview-plan');
  const boom = Object.assign(new Error('database is locked'), { code: 'sqlite_busy' });
  const plan = await planPreview('/p', 'x.html', 's-1', {
    isAuthorizedReviewProject: async () => true,
    scratchpadIdentity: () => null,
    resolveReviewFile: async () => { throw boom; },
  });
  assert.equal(plan.kind, 'incomplete');
  assert.equal(plan.cause, boom);
  assert.equal(JSON.parse(JSON.stringify(plan)).cause, undefined);
  assert.deepEqual(Object.keys(plan).sort(), ['kind', 'payload', 'status']);
});

// ---------------------------------------------------------------------------------------------
// The local path is untouched
// ---------------------------------------------------------------------------------------------

test('a local request resolves false and the local handler sees req.readableFlowing === null', async () => {
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine('http://127.0.0.1:1'), timers, fetchImpl: forbiddenFetch() });
  const seenLocal = { runs: 0, flowing: 'unset' };
  const localImpl = (req, res) => {
    seenLocal.runs += 1;
    seenLocal.flowing = req.readableFlowing;
    localImplementation(req, res);
  };
  const hub = await startHub(() => wire.deps, localImpl);
  try {
    const response = await callHub(`${hub.url}/api/reviews/document?path=%2Flocal.md&sessionId=hub-local-1`);
    assert.equal(response.status, 404);
    assert.equal(jsonOf(response).code, 'local_handler');
    assert.deepEqual(hub.seen.results, [false], 'the hook declined for a local target');
    assert.deepEqual(hub.seen.flowingBefore, [null]);
    assert.deepEqual(hub.seen.flowingAfter, [null], 'the request stream stays virgin (readableFlowing === null)');
    assert.equal(seenLocal.runs, 1);
    assert.equal(seenLocal.flowing, null, 'the local handler runs in the same tick, with the stream untouched');
    assert.equal(wire.fetchCalls.length, 0);
    assert.deepEqual(timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
  }
});

test('an unclassified review path takes the local path with the stream untouched', async () => {
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine('http://127.0.0.1:1'), timers, fetchImpl: forbiddenFetch() });
  const hub = await startHub(() => wire.deps);
  try {
    const response = await callHub(`${hub.url}/api/reviews/zzz?machine=${BOX_ID}`);
    assert.equal(response.status, 404);
    assert.equal(jsonOf(response).code, 'local_handler');
    assert.deepEqual(hub.seen.results, [false]);
    assert.deepEqual(hub.seen.flowingAfter, [null]);
    assert.equal(wire.fetchCalls.length, 0, 'an unclassified path is never dialled (no prefix forwarding)');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
  }
});

// ---------------------------------------------------------------------------------------------
// Binary passthrough — the review response allowlist adds the CSP header file-raw depends on
// ---------------------------------------------------------------------------------------------

test('binary passthrough: a box file-raw answer keeps its content-security-policy and never leaks a set-cookie', async () => {
  const bytes = Buffer.concat([Buffer.from('---\ntitle: x\n---\n'), crypto.randomBytes(2048)]);
  const box = await startBox((req, res, state) => {
    state.url = req.url;
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(bytes.length),
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Referrer-Policy': 'no-referrer',
      'Set-Cookie': 'box_only=1', // not on the response allowlist: must not be copied
    });
    res.end(bytes);
  });
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine(box.url), timers });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run'); });
  try {
    const response = await callHub(`${hub.url}/api/reviews/file-raw?project=%2Fp&path=a.md&machine=${BOX_ID}&token=T`);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(response.headers['content-security-policy'], "default-src 'none'; sandbox");
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.equal(response.headers['content-length'], String(bytes.length));
    assert.equal(response.headers['set-cookie'], undefined, 'the response allowlist is closed');
    assert.equal(response.body.length, bytes.length);
    assert.equal(crypto.createHash('sha256').update(response.body).digest('hex'),
      crypto.createHash('sha256').update(bytes).digest('hex'), 'the bytes come back verbatim');
    const boxUrl = new URL(box.state.url, 'http://box');
    assert.equal(boxUrl.pathname, '/api/reviews/file-raw');
    assert.equal(boxUrl.searchParams.has('token'), false);
    assert.deepEqual(timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

test('binary passthrough: the box\'s own status and body pass through verbatim (PUT file 409 changed)', async () => {
  const payload = { ok: false, code: 'changed', error: 'file changed on disk', blob: 'old' };
  const box = await startBox((req, res, state) => {
    state.headers = req.headers;
    collectBody(req).then((body) => {
      state.body = body;
      replyJson(res, 409, payload, { 'Retry-After': '7' });
    });
  });
  const timers = timerHarness();
  const wire = hubDeps({ machine: reachableMachine(box.url), timers });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run'); });
  const requestBody = Buffer.from(JSON.stringify({ project: '/p', path: 'a.md', bytes: 'aGk=', ifMatchBlob: 'stale' }));
  try {
    const response = await callHub(`${hub.url}/api/reviews/file?machine=${BOX_ID}&token=T`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(requestBody.length), 'If-Match': '"blob"' },
      body: requestBody,
    });
    assert.equal(response.status, 409, 'the box status is returned verbatim, never rewritten');
    assert.deepEqual(jsonOf(response), payload);
    assert.equal(response.headers['retry-after'], '7', "the box's own retry hint survives");
    assert.equal(box.state.body.toString('utf8'), requestBody.toString('utf8'), 'the write body crosses byte-identically');
    assert.equal(box.state.headers['if-match'], '"blob"', 'If-Match is on the request allowlist (RFC 9110)');
    assert.equal(box.state.headers.authorization, PEER_HEADERS.Authorization);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await stop(hub.server);
    await stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// With NO injected fetchImpl the forward dials through the process row-pinned
// fetch. The defect: the module passed
// `fetchImpl: d.fetchImpl` (undefined in production) to every dial, so lib/peer-stream-forward.js
// fell back to a bare global fetch and a self-signed LAN-TLS box row failed
// DEPTH_ZERO_SELF_SIGNED_CERT ~7/h. The fix resolves the injected fetchImpl when it is a function,
// else the lazy `require('./peer-row-fetch').peerRowFetch`. The module requires that file AT DIAL
// TIME, so a require.cache entry is the seam.
// ---------------------------------------------------------------------------------------------

const PEER_ROW_FETCH_PATH = require.resolve('../lib/peer-row-fetch');

/**
 * Install a recording stub as `lib/peer-row-fetch.js` in the require cache for one test, restored in
 * its `finally`. `impl` is the underlying transport (defaults to the real global fetch, so the box is
 * reached for real over the socket); every dial through the pinned fetch is recorded.
 */
function stubPeerRowFetch(impl = (url, init) => globalThis.fetch(url, init)) {
  const calls = [];
  const previous = require.cache[PEER_ROW_FETCH_PATH];
  require.cache[PEER_ROW_FETCH_PATH] = {
    id: PEER_ROW_FETCH_PATH,
    filename: PEER_ROW_FETCH_PATH,
    loaded: true,
    exports: { peerRowFetch: (url, init) => { calls.push([url, init]); return impl(url, init); } },
  };
  return {
    calls,
    restore() {
      if (previous) require.cache[PEER_ROW_FETCH_PATH] = previous;
      else delete require.cache[PEER_ROW_FETCH_PATH];
    },
  };
}

/** hubDeps() with the injected fetchImpl REMOVED — production callers (api-reviews.js:568) pass none. */
function hubDepsNoFetch(opts) {
  const wire = hubDeps(opts);
  delete wire.deps.fetchImpl;
  return wire;
}

test('with no injected fetchImpl a POST forward dials through the row-pinned peerRowFetch', async () => {
  const box = await startBox((req, res, state) => {
    state.url = req.url;
    state.method = req.method;
    state.authorization = req.headers.authorization;
    collectBody(req).then((body) => {
      state.body = body;
      replyJson(res, 200, { ok: true, via: 'peerRowFetch' });
    });
  });
  const wire = hubDepsNoFetch({ machine: reachableMachine(box.url) });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run'); });
  const pinned = stubPeerRowFetch();
  try {
    const response = await callHub(`${hub.url}/api/reviews/document-review?machine=${BOX_ID}&token=T`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ project: '/p', path: 'a.md' })),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(jsonOf(response), { ok: true, via: 'peerRowFetch' });
    assert.equal(pinned.calls.length, 1, 'the default dial is the row-pinned peerRowFetch, never a bare global fetch');
    const dialUrl = new URL(String(pinned.calls[0][0]));
    assert.equal(dialUrl.origin, box.url);
    assert.equal(dialUrl.pathname, '/api/reviews/document-review');
    assert.equal(pinned.calls[0][1].method, 'POST');
    assert.equal(box.state.method, 'POST');
    assert.equal(box.state.authorization, PEER_HEADERS.Authorization, 'the peer credential still crosses');
    assert.equal(hub.seen.localCalls, 0);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    pinned.restore();
    await stop(hub.server);
    await stop(box.server);
  }
});

test('the hub-shell plan dial (forwardMachineHttp deps.fetchImpl) is the row-pinned fetch by default', async () => {
  const SCOPE_ID = 'f'.repeat(32);
  const box = await splitBox(SCOPE_ID, []);
  const wire = hubDepsNoFetch({ machine: reachableMachine(box.url) });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run for a remote hub-shell key'); });
  const pinned = stubPeerRowFetch();
  remoteScopes.clear();
  try {
    const response = await callHub(`${hub.url}/api/reviews/file-preview?project=%2Fp&path=docs%2Freport.html&machine=${BOX_ID}&token=T`);
    assert.equal(response.status, 200);
    assert.equal(box.state.planCalled, true, 'the box was asked for the plan');
    assert.equal(pinned.calls.length, 1, 'the plan dial goes through the row-pinned peerRowFetch');
    const dialUrl = new URL(String(pinned.calls[0][0]));
    assert.equal(dialUrl.origin, box.url);
    assert.equal(dialUrl.pathname, '/api/reviews/file-preview-scope');
    assert.equal(hub.seen.localCalls, 0);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    pinned.restore();
    await stop(hub.server);
    await stop(box.server);
  }
});

test('a scope-routed resource streams through the row-pinned fetch by default', async () => {
  const SCOPE_ID = 'ab'.repeat(16);
  const CSS = Buffer.from('.x{color:red}');
  const box = await splitBox(SCOPE_ID, [
    { pathname: `/api/reviews/file-preview-resource/${SCOPE_ID}/x.css`, type: 'text/css; charset=utf-8', body: CSS },
  ]);
  const wire = hubDepsNoFetch({ machine: reachableMachine(box.url) });
  const hub = await startHub(() => wire.deps, () => { throw new Error('local handler must not run for a remote scope'); });
  const pinned = stubPeerRowFetch();
  remoteScopes.clear();
  assert.equal(remoteScopes.record(SCOPE_ID, BOX_ID), true);
  try {
    const response = await callHub(`${hub.url}/api/reviews/file-preview-resource/${SCOPE_ID}/x.css`);
    assert.equal(response.status, 200);
    assert.equal(response.body.toString('utf8'), CSS.toString('utf8'));
    assert.equal(pinned.calls.length, 1, 'the resource dial goes through the row-pinned peerRowFetch');
    assert.equal(new URL(String(pinned.calls[0][0])).pathname, `/api/reviews/file-preview-resource/${SCOPE_ID}/x.css`);
    assert.equal(hub.seen.localCalls, 0);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    pinned.restore();
    await stop(hub.server);
    await stop(box.server);
  }
});

