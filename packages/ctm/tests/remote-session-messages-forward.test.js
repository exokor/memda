'use strict';

// The CANONICAL conversation read for a BOX-OWNED session, unit half.
//
// `/api/session/messages` (server.js's apiSessionMessages, the read the Conv view polls) was
// registered local-only in lib/api/sessions.js, so a box-owned session's Conv showed NOTHING on the
// hub — for Claude and Codex too, not just dsh: the hub holds no session row for a mirror id, so its
// own reader answered empty. The path is added to lib/remote-session-forward.js's
// FORWARDED_SESSION_ROUTES and dispatched through the existing `serveMirrorOrLocal` seam. ONE
// generic forward — no dsh-only route, no hub mirror file.
//
// The one shape difference from every other forwarded member: this route's session id is the `?id=`
// QUERY parameter (server.js: `url.searchParams.get('id')`), not a path segment. `serveMirrorOrLocal`
// is therefore driven here exactly as lib/api/sessions.js:1323 drives it — the encoded id IS the
// query value — and the route-table proof that the registration passes that value lives next door in
// tests-integration/remote-session-forward.test.js (a route-table test is integration-tier in this
// repo: `api-router` is a classed heavy module and tests-integration/api-router-parity.test.js is
// where the router is inspected; this file stays unit-clean).
//
// Hermetic by construction: no port is bound (the classifier's `binds-real-port-listen` / H-8 rule),
// the upstream fetch is INJECTED, the response is a capture Writable and the request a plain
// Readable, so the bytes, the status, the copied headers and the rewritten query are observed
// without a socket. No wall clock is read: the deadline timer is injected and fired by hand.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Writable, Readable } = require('node:stream');
const crypto = require('node:crypto');

const forward = require('../lib/remote-session-forward');

const SESSION_ID = 'box-session-1';       // a box-owned (mirror) session
const LOCAL_SESSION_ID = 'local-session-9';
const BOX_ID = 'box-instance-13';
const BOX_NAME = 'Box Alpha';
const BOX_URL = 'http://127.0.0.1:9';
const PEER_HEADERS = Object.freeze({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' });
const MIRROR = Object.freeze({ machineInstanceId: BOX_ID, machineName: BOX_NAME, health: 'reachable', source: 'catalog', at: 0 });

// ---------------------------------------------------------------------------------------------
// Harness — no sockets, no timers, no wall clock
// ---------------------------------------------------------------------------------------------

/**
 * The response the seam writes into: a real Writable (so `pipeline(Readable.fromWeb(...), res)` and
 * its `close`/`writableEnded`/`destroyed` contract are the runtime's, not a mock's) plus the two
 * `ServerResponse` members the forwarder touches.
 */
class CaptureResponse extends Writable {
  constructor() {
    super();
    this.status = null;
    this.headers = null;
    this.chunks = [];
  }
  writeHead(status, headers) {
    this.status = status;
    this.headers = headers || {};
    this.headersSent = true;
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
  get body() {
    return Buffer.concat(this.chunks);
  }
  json() {
    return JSON.parse(this.body.toString('utf8'));
  }
}

/** An IncomingMessage stand-in: never ends, so it never emits `close` mid-test. */
function fakeRequest(method = 'GET', headers = {}) {
  const req = new Readable({ read() {} });
  req.method = method;
  req.headers = headers;
  req.complete = true;
  return req;
}

/** The deadline timer is INJECTED and only ever fired by hand — no real time passes in this file. */
function timerHarness() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    pending: () => [...timers.values()].map((t) => t.ms),
    fireAll: () => { for (const [id, timer] of [...timers.entries()]) { timers.delete(id); timer.fn(); } },
  };
}

function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

/**
 * The deps a hub test injects: a fake catalog that claims exactly ONE box-owned session id, an
 * injected fetch (recording), injected timers and a fake credential.
 */
function hubDeps({ machine, mirror = MIRROR, fetchImpl, peerHeaders = PEER_HEADERS, timers = timerHarness(), env = {} } = {}) {
  const fetchCalls = [];
  const inner = fetchImpl || (() => Promise.reject(new Error('no fetchImpl was injected')));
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

function reachableMachine() {
  return { instanceId: BOX_ID, displayName: BOX_NAME, url: BOX_URL, health: 'reachable', enabled: true };
}

/** Drive the seam exactly as lib/api/sessions.js:1323 does — the encoded id IS `?id=`. */
async function read(pathWithQuery, deps, sessionId, localHandler) {
  const res = new CaptureResponse();
  const req = fakeRequest('GET', { Authorization: 'Bearer hub-device-token', Cookie: 'ctm_token=HUBTOKEN' });
  const url = new URL(pathWithQuery, 'http://hub.test');
  const local = localHandler || (() => 'local');
  const handled = await forward.serveMirrorOrLocal(req, res, url, sessionId, local, deps);
  return { handled, res };
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// The closed set and the predicate
// ---------------------------------------------------------------------------------------------

test('the canonical Conv read is a forwarded member, anchored on the fixed pathname', () => {
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/session/messages'), true);
  assert.equal(forward.isForwardedSessionRoute('get', '/api/session/messages'), true, 'the verb is case-insensitive');
  // The session id is a QUERY parameter here, so the PATHNAME is the whole lexical surface: the
  // predicate is fed `url.pathname` (the callers' convention, see isMirrorSessionRequest below), and
  // every query a client hangs off the read is invisible to it. `new URL(...)` is how the query is
  // split off — pin that split rather than feeding a raw `?...` string the predicate never sees.
  const withQuery = new URL(`http://hub.test/api/session/messages?id=${SESSION_ID}&limit=200`);
  assert.equal(withQuery.pathname, '/api/session/messages');
  assert.equal(forward.isForwardedSessionRoute('GET', withQuery.pathname), true);
  // Anchored: the wrong verb, a deeper path and the PLURAL neighbourhood stay on this host.
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/session/messages'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/session/messages/extra'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/messages'), false);
  // The neighbouring singular read is not swept in by the new member.
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/session/message-content'), false);
});

test('isMirrorSessionRequest is true for a box-owned id on the Conv path, false for a local one', () => {
  const catalog = {
    getMirrorSessionMachine: (id) => (id === SESSION_ID ? { machineInstanceId: BOX_ID, machineName: BOX_NAME } : null),
  };
  const req = (method) => ({ method });
  const url = new URL(`http://hub.test/api/session/messages?id=${SESSION_ID}`);
  assert.equal(forward.isMirrorSessionRequest(req('GET'), url, SESSION_ID, { catalog }), true);
  assert.equal(forward.isMirrorSessionRequest(req('GET'), url, LOCAL_SESSION_ID, { catalog }), false);
  assert.equal(forward.isMirrorSessionRequest(req('POST'), url, SESSION_ID, { catalog }), false,
    'a non-forwarded verb never even looks the session up');
  assert.equal(forward.isMirrorSessionRequest(req('GET'), new URL('http://hub.test/api/session/prompt-version'), SESSION_ID, { catalog }), false);
});

// ---------------------------------------------------------------------------------------------
// The forward itself
// ---------------------------------------------------------------------------------------------

test('a box-owned Conv read is served by the box, byte-faithful, with the same page shape as a local read', async () => {
  // The page shape a local apiSessionMessages answers with: a JSON body plus its content type. The
  // hub hands the box's bytes through verbatim — the client parses one shape either way.
  const payload = Buffer.from(JSON.stringify({
    ok: true,
    contractVersion: 4,
    status: 'ok',
    messages: [{ role: 'assistant', text: 'from the box' }],
    page: { hasMore: false, nextCursor: null },
  }));
  const timers = timerHarness();
  const wire = hubDeps({
    machine: reachableMachine(),
    timers,
    fetchImpl: () => Promise.resolve(new Response(payload, {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    })),
  });
  let localRuns = 0;

  const { handled, res } = await read(
    `/api/session/messages?id=${SESSION_ID}&limit=200&afterCursor=c1&token=HUBTOKEN`,
    wire.deps,
    SESSION_ID,
    () => { localRuns += 1; return 'local'; },
  );

  assert.equal(handled, undefined, 'the forward fully answers the response — the local handler is not reached');
  assert.equal(localRuns, 0, 'the local handler must never run for a box-owned id');
  assert.equal(res.status, 200);
  assert.equal(sha256(res.body), sha256(payload), 'the box page comes back byte-identical');
  assert.deepEqual(res.json(), JSON.parse(payload.toString('utf8')), 'the SAME page shape a local read serves');
  // `_pickResponseHeaders` reads the box response through the WHATWG Headers accessor, so the
  // copied names are lowercase — exactly what the real writeHead received from a real box.
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');

  // The box is dialled with the PEER credential, never the browser's, and never the cookie.
  assert.equal(wire.fetchCalls.length, 1, 'exactly one box read');
  const [target, init] = wire.fetchCalls[0];
  assert.equal(init.method, 'GET');
  assert.equal(init.headers.Authorization, PEER_HEADERS.Authorization);
  assert.equal(init.headers['X-CTM-Sync-Peer'], PEER_HEADERS['X-CTM-Sync-Peer']);
  assert.equal(Object.prototype.hasOwnProperty.call(init.headers, 'Cookie'), false, 'the hub cookie is never forwarded');
  assert.equal(init.body, undefined, 'a GET carries no body upstream');
  assert.equal(init.redirect, 'manual');

  // The path and query ride through, minus what belongs to the first hop.
  const boxUrl = new URL(String(target));
  assert.equal(boxUrl.origin, BOX_URL);
  assert.equal(boxUrl.pathname, '/api/session/messages');
  assert.equal(boxUrl.searchParams.get('id'), SESSION_ID);
  assert.equal(boxUrl.searchParams.has('token'), false, 'the hub token is stripped for the box');
  assert.deepEqual([...boxUrl.searchParams.keys()], ['id', 'limit', 'afterCursor']);
  assert.deepEqual(timers.pending(), [], 'the deadline timer is cleared on a completed read');
});

test('a LOCAL session is answered locally, in the same tick, and never dialled', async () => {
  const wire = hubDeps({ machine: reachableMachine() });
  const calls = [];
  let returned = false;
  let ranBeforeReturn = null;
  const sentinel = { handled: 'local' };
  const res = new CaptureResponse();
  const req = fakeRequest('GET');
  const url = new URL(`http://hub.test/api/session/messages?id=${LOCAL_SESSION_ID}&limit=50`);
  const localHandler = (r, s, u, encodedId) => {
    ranBeforeReturn = !returned;
    calls.push({ req: r, res: s, url: u, encodedId });
    return sentinel;
  };

  const result = forward.serveMirrorOrLocal(req, res, url, url.searchParams.get('id'), localHandler, wire.deps);
  returned = true;

  assert.equal(result, sentinel, "the local handler's return value is passed through");
  assert.equal(calls.length, 1, 'the local handler ran exactly once');
  assert.equal(ranBeforeReturn, true, 'it ran in the SAME tick, before serveMirrorOrLocal returned');
  assert.equal(calls[0].encodedId, LOCAL_SESSION_ID, 'the raw query value is handed to the local handler');
  assert.equal(wire.fetchCalls.length, 0, 'the box is never dialled for a local session');
  assert.equal(res.status, null, 'and nothing is written here — the local handler owns the response');
});

test('a missing ?id= falls through to the local handler, which owns its own 4xx', async () => {
  const wire = hubDeps({ machine: reachableMachine() });
  const seenIds = [];
  const res = new CaptureResponse();
  const req = fakeRequest('GET');
  const url = new URL('http://hub.test/api/session/messages?limit=50');
  const localHandler = (r, s, u, encodedId) => { seenIds.push(encodedId); return 'local'; };

  const result = forward.serveMirrorOrLocal(req, res, url, url.searchParams.get('id'), localHandler, wire.deps);

  assert.equal(result, 'local');
  assert.deepEqual(seenIds, [null], 'the local handler sees exactly what the query carried');
  assert.equal(wire.fetchCalls.length, 0);
});

test('a box failure answers the EXISTING forward error shape — never a fabricated empty page', async () => {
  const timers = timerHarness();
  const machine = { ...reachableMachine(), health: 'unreachable' };
  const wire = hubDeps({ machine, timers });
  let localRuns = 0;

  const { handled, res } = await read(
    `/api/session/messages?id=${SESSION_ID}&limit=200`,
    wire.deps,
    SESSION_ID,
    () => { localRuns += 1; return 'local'; },
  );

  assert.equal(handled, undefined, 'the refusal is written here (the local handler is not reached)');
  assert.equal(localRuns, 0, 'the hub must not answer a box-owned read locally');
  assert.equal(res.status, 503);
  const body = res.json();
  assert.equal(body.ok, false);
  assert.equal(body.code, 'machine_unreachable', 'the one refusal shape both forwarders write');
  assert.match(body.error, new RegExp(BOX_NAME));
  assert.equal(body.machine, BOX_ID);
  assert.equal(body.machineName, BOX_NAME);
  assert.equal(res.headers['Retry-After'], '2');
  // The refusal is a REFUSAL: no page the client could mistake for "this session has no rows".
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'messages'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'page'), false);
  assert.equal(wire.fetchCalls.length, 0, 'an unreachable box is never dialled');
  assert.deepEqual(timers.pending(), []);
});

test('a dial that fails answers the same refusal shape, naming the cause — not an empty page', async () => {
  const timers = timerHarness();
  const wire = hubDeps({
    machine: reachableMachine(),
    timers,
    fetchImpl: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
  });
  let localRuns = 0;

  const { handled, res } = await read(
    `/api/session/messages?id=${SESSION_ID}`,
    wire.deps,
    SESSION_ID,
    () => { localRuns += 1; return 'local'; },
  );

  assert.equal(handled, undefined, 'the refusal is written here');
  assert.equal(localRuns, 0);
  assert.equal(wire.fetchCalls.length, 1, 'the dial was attempted');
  assert.equal(res.status, 503);
  const body = res.json();
  assert.equal(body.code, 'machine_unreachable');
  assert.equal(body.detail, 'ECONNREFUSED', 'the cause rides the existing detail field');
  assert.equal(body.machine, BOX_ID);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'messages'), false);
  assert.deepEqual(timers.pending(), [], 'the deadline timer is cleared on the failure path too');
});

test('a stalled box hits the deadline and answers the same refusal shape (detail timeout)', async () => {
  const timers = timerHarness();
  const wire = hubDeps({
    machine: reachableMachine(),
    timers,
    fetchImpl: (_target, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      });
    }),
  });
  let localRuns = 0;

  const pending = read(
    `/api/session/messages?id=${SESSION_ID}`,
    wire.deps,
    SESSION_ID,
    () => { localRuns += 1; return 'local'; },
  );
  assert.deepEqual(timers.pending(), [forward.FORWARD_DEADLINE_MS], 'one deadline timer for the dial');
  timers.fireAll();
  const { handled, res } = await pending;

  assert.equal(handled, undefined, 'the refusal is written here');
  assert.equal(localRuns, 0);
  assert.equal(res.status, 503);
  const body = res.json();
  // A stall (no headers before the deadline) is the box being SLOW, not
  // down — same 503 refusal shape, its own retryable machine_slow code.
  assert.equal(body.code, 'machine_slow');
  assert.equal(body.retryable, true);
  assert.equal(body.detail, 'timeout');
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'messages'), false);
});
