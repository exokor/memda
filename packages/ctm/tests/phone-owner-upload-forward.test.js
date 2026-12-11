'use strict';

// The phone's
// attachment upload for a BOX-owned session, unit half.
//
// "Bytes live with the session." The phone uploads `POST /api/mobile/attachments/upload?kind&
// filename` to its anchor CTM and puts the absolute `path` the handler returns into the prompt text
// (`[Image #N: "<path>"]`). For a session owned by another box the agent runs THERE, so an anchor path
// names a file the box cannot open. The upload therefore carries `session_id` (the composer's own open
// session) and this hub dispatches it through the same `serveMirrorOrLocal` seam every other
// session-scoped forward uses: a MIRROR id is stream-forwarded to the owner's identical route, a local
// id (or no id at all — Memda chat) keeps the anchor-local upload byte-identical.
//
// The one shape difference from a path-segment member: the session id rides the `session_id` QUERY
// parameter (like `?id=` on `/api/session/messages`), so the route predicate's whole lexical surface is
// the fixed pathname and `api-prompts.js:828` passes `url.searchParams.get('session_id')` as the id.
// The seam is driven here exactly as that dispatch line drives it.
//
// Hermetic by construction: no port is bound, the upstream fetch is INJECTED (a "stub stream forward"),
// the response is a capture Writable and the request a plain Readable, so the bytes, the status, the
// copied headers and the rewritten query are observed without a socket. No wall clock is read: the
// deadline timer is injected and only ever fired by hand. No `process.env` is written at any level —
// the fake peer credential is an injected `buildPeerControlHeaders`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Writable, Readable } = require('node:stream');
const crypto = require('node:crypto');

const forward = require('../lib/remote-session-forward');

const SESSION_ID = 'box-session-att-1';   // a box-owned (mirror) session
const LOCAL_SESSION_ID = 'local-session-att-9';
const BOX_ID = 'box-instance-upload-1';
const BOX_NAME = 'Box A';
const BOX_URL = 'http://127.0.0.1:9';
const PEER_HEADERS = Object.freeze({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' });
const MIRROR = Object.freeze({ machineInstanceId: BOX_ID, machineName: BOX_NAME, health: 'reachable', source: 'catalog', at: 0 });

// The bytes the phone is uploading: not text, so a re-encode or a truncation is visible.
const UPLOAD_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x7f, 0x01]);

// ---------------------------------------------------------------------------------------------
// Harness — no sockets, no timers, no wall clock
// ---------------------------------------------------------------------------------------------

/** The response the seam writes into: a real Writable plus the two ServerResponse members it touches. */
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

/**
 * An IncomingMessage stand-in for a fully received POST: `complete` is true (Node sets it once the
 * body is in), so the forwarder's request-`close` abort path can never fire mid-test.
 */
function fakeRequest(method = 'POST', headers = {}, body = UPLOAD_BYTES) {
  const req = body == null ? new Readable({ read() {} }) : Readable.from([Buffer.from(body)]);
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

/** Drain the web-stream body the forwarder hands the injected fetch (Readable.toWeb(req)). */
async function readWebBody(body) {
  if (body == null) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * The deps a hub test injects: a stub catalog that claims exactly ONE box-owned session id, a stub
 * stream forward (injected `fetch`), injected timers and a fake peer credential.
 */
function hubDeps({ machine, mirror = MIRROR, fetchImpl, peerHeaders = PEER_HEADERS } = {}) {
  const fetchCalls = [];
  const inner = fetchImpl || (() => Promise.reject(new Error('no fetchImpl was injected')));
  const recording = (...args) => { fetchCalls.push(args); return inner(...args); };
  const timers = timerHarness();
  return {
    fetchCalls,
    timers,
    deps: {
      catalog: {
        getMirrorSessionMachine: (sessionId) => (sessionId === SESSION_ID ? mirror : null),
        machineRowForMirror: () => machine,
      },
      buildPeerControlHeaders: () => peerHeaders,
      fetchImpl: recording,
      env: {},
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    },
  };
}

function reachableMachine() {
  return { instanceId: BOX_ID, displayName: BOX_NAME, url: BOX_URL, health: 'reachable', enabled: true };
}

/** Drive the seam exactly as api-prompts.js:828 does — the encoded id IS the `session_id` query. */
function upload(pathWithQuery, deps, localHandler, { body = UPLOAD_BYTES } = {}) {
  const res = new CaptureResponse();
  // Node's IncomingMessage lowercases every header name — the forwarder's allowlist is lowercase too.
  const req = fakeRequest('POST', {
    authorization: 'Bearer hub-device-token',
    cookie: 'ctm_token=HUBTOKEN',
    'content-type': 'image/png',
    'content-length': String(body.length),
    'x-ctm-upload-request-id': 'req-ignored-by-query-test',
  }, body);
  const url = new URL(pathWithQuery, 'http://hub.test');
  const local = localHandler || (() => 'local');
  const handled = forward.serveMirrorOrLocal(req, res, url, url.searchParams.get('session_id') || '', local, deps);
  return { handled, res };
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// The closed set and the predicate
// ---------------------------------------------------------------------------------------------

test('the mobile attachment upload is a forwarded member, anchored on the fixed pathname', () => {
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/mobile/attachments/upload'), true);
  assert.equal(forward.isForwardedSessionRoute('post', '/api/mobile/attachments/upload'), true, 'the verb is case-insensitive');
  // The session id is a QUERY parameter, so the pathname is the whole lexical surface: every query the
  // phone hangs off the upload (kind, filename, request_id, session_id) is invisible to the predicate.
  const withQuery = new URL(`http://hub.test/api/mobile/attachments/upload?kind=image&filename=a.png&session_id=${SESSION_ID}`);
  assert.equal(withQuery.pathname, '/api/mobile/attachments/upload');
  assert.equal(forward.isForwardedSessionRoute('POST', withQuery.pathname), true);
  // Anchored: the wrong verb, a deeper path and the neighbouring mobile routes stay on this host.
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/mobile/attachments/upload'), false);
  assert.equal(forward.isForwardedSessionRoute('PUT', '/api/mobile/attachments/upload'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/mobile/attachments/upload/extra'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/mobile/attachments'), false);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/images/upload'), false);
});

test('isMirrorSessionRequest is true for a box-owned id, false for a local one or no id', () => {
  const catalog = {
    getMirrorSessionMachine: (id) => (id === SESSION_ID ? { machineInstanceId: BOX_ID, machineName: BOX_NAME } : null),
  };
  const req = (method) => ({ method });
  const url = new URL('http://hub.test/api/mobile/attachments/upload?kind=image');
  assert.equal(forward.isMirrorSessionRequest(req('POST'), url, SESSION_ID, { catalog }), true);
  assert.equal(forward.isMirrorSessionRequest(req('POST'), url, LOCAL_SESSION_ID, { catalog }), false);
  assert.equal(forward.isMirrorSessionRequest(req('POST'), url, '', { catalog }), false, 'no session id never forwards');
  assert.equal(forward.isMirrorSessionRequest(req('GET'), url, SESSION_ID, { catalog }), false,
    'a non-forwarded verb never even looks the session up');
});

// ---------------------------------------------------------------------------------------------
// The forward itself
// ---------------------------------------------------------------------------------------------

test('an upload naming a box session is forwarded with query and body preserved, and the box JSON returned', async () => {
  // What the box's own handleUploadMobileAttachment answers with: the path the phone pastes into the
  // prompt. It names a file on the BOX filesystem, which is the whole point of the forward.
  const boxPayload = Buffer.from(JSON.stringify({
    id: 4242,
    filename: 'phone-image-1710000000000-0.png',
    path: '/srv/box-data/ctm-attachments/phone-image-1710000000000-0.png',
    url: '/api/images/file/phone-image-1710000000000-0.png',
    kind: 'image',
    originalName: 'photo.png',
    mimeType: 'image/png',
    size: UPLOAD_BYTES.length,
  }));
  let seenBody = null;
  const wire = hubDeps({
    machine: reachableMachine(),
    fetchImpl: async (_target, init) => {
      seenBody = await readWebBody(init.body);
      return new Response(boxPayload, {
        status: 201,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    },
  });
  let localRuns = 0;

  const { handled, res } = upload(
    `/api/mobile/attachments/upload?kind=image&filename=photo.png&request_id=req-9&session_id=${SESSION_ID}&token=HUBTOKEN`,
    wire.deps,
    () => { localRuns += 1; return 'local'; },
  );
  await handled;

  assert.equal(localRuns, 0, 'the local handler must never run for a box-owned session');
  assert.equal(res.status, 201, "the box's own status rides through");
  assert.equal(sha256(res.body), sha256(boxPayload), "the box's JSON comes back byte-identical");
  const body = res.json();
  assert.equal(body.path, '/srv/box-data/ctm-attachments/phone-image-1710000000000-0.png',
    'the returned path is the BOX-relative path the agent will open');
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');

  // The box is dialled with the PEER credential, never the browser's, and never the cookie.
  assert.equal(wire.fetchCalls.length, 1, 'exactly one box upload');
  const [target, init] = wire.fetchCalls[0];
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, PEER_HEADERS.Authorization);
  assert.equal(init.headers['X-CTM-Sync-Peer'], PEER_HEADERS['X-CTM-Sync-Peer']);
  assert.equal(Object.prototype.hasOwnProperty.call(init.headers, 'Cookie'), false, 'the hub cookie is never forwarded');
  assert.equal(init.redirect, 'manual');
  assert.equal(sha256(seenBody), sha256(UPLOAD_BYTES), 'the raw body rides through byte-for-byte');
  assert.equal(init.headers['content-type'], 'image/png', 'the body content type is preserved');
  assert.equal(init.duplex, 'half', 'the body is streamed, not buffered by the hub');

  // The path and query ride through, minus only what belongs to the first hop.
  const boxUrl = new URL(String(target));
  assert.equal(boxUrl.origin, BOX_URL);
  assert.equal(boxUrl.pathname, '/api/mobile/attachments/upload');
  assert.equal(boxUrl.searchParams.get('kind'), 'image');
  assert.equal(boxUrl.searchParams.get('filename'), 'photo.png');
  assert.equal(boxUrl.searchParams.get('request_id'), 'req-9');
  assert.equal(boxUrl.searchParams.get('session_id'), SESSION_ID);
  assert.equal(boxUrl.searchParams.has('token'), false, 'the hub token is stripped for the box');
  assert.deepEqual([...boxUrl.searchParams.keys()], ['kind', 'filename', 'request_id', 'session_id']);
  assert.deepEqual(wire.timers.pending(), [], 'the deadline timer is cleared on a completed upload');
});

test('the upload request-id HEADER reaches the box too (the uploader retries on it)', async () => {
  let seen = null;
  const wire = hubDeps({
    machine: reachableMachine(),
    fetchImpl: async (_target, init) => {
      seen = init.headers;
      return jsonResponse({ ok: true, path: '/box/only.png' }, { status: 201 });
    },
  });
  const res = new CaptureResponse();
  const req = fakeRequest('POST', {
    'content-type': 'image/png',
    'content-length': String(UPLOAD_BYTES.length),
    'x-ctm-upload-request-id': 'phone-upload-req-77',
  });
  const url = new URL(`http://hub.test/api/mobile/attachments/upload?kind=image&filename=a.png&session_id=${SESSION_ID}`);
  await forward.serveMirrorOrLocal(req, res, url, url.searchParams.get('session_id') || '', () => 'local', wire.deps);

  assert.equal(seen['x-ctm-upload-request-id'], 'phone-upload-req-77');
  assert.equal(res.json().path, '/box/only.png');
});

test('no session_id (Memda chat) is answered locally, in the same tick, and never dialled', () => {
  const wire = hubDeps({ machine: reachableMachine() });
  const calls = [];
  let returned = false;
  let ranBeforeReturn = null;
  const sentinel = { handled: 'local' };
  const res = new CaptureResponse();
  const req = fakeRequest('POST');
  const url = new URL('http://hub.test/api/mobile/attachments/upload?kind=file&filename=notes.txt');
  const localHandler = (r, s, u, encodedId) => {
    ranBeforeReturn = !returned;
    calls.push({ req: r, res: s, url: u, encodedId });
    return sentinel;
  };

  const result = forward.serveMirrorOrLocal(req, res, url, url.searchParams.get('session_id') || '', localHandler, wire.deps);
  returned = true;

  assert.equal(result, sentinel, "the local handler's return value is passed through");
  assert.equal(calls.length, 1, 'the local handler ran exactly once');
  assert.equal(ranBeforeReturn, true, 'it ran in the SAME tick, before serveMirrorOrLocal returned');
  assert.equal(calls[0].encodedId, '', 'an absent session_id reaches the local handler as the empty string');
  assert.equal(wire.fetchCalls.length, 0, 'the box is never dialled without a session id');
  assert.equal(res.status, null, 'and nothing is written here — the local handler owns the response');
});

test('a LOCAL session id is answered locally and never dialled', () => {
  const wire = hubDeps({ machine: reachableMachine() });
  const seenIds = [];
  const res = new CaptureResponse();
  const req = fakeRequest('POST');
  const url = new URL(`http://hub.test/api/mobile/attachments/upload?kind=image&session_id=${LOCAL_SESSION_ID}`);
  const localHandler = (r, s, u, encodedId) => { seenIds.push(encodedId); return 'local'; };

  const result = forward.serveMirrorOrLocal(req, res, url, url.searchParams.get('session_id') || '', localHandler, wire.deps);

  assert.equal(result, 'local');
  assert.deepEqual(seenIds, [LOCAL_SESSION_ID], 'the raw query value is handed to the local handler');
  assert.equal(wire.fetchCalls.length, 0);
});

test('an unreachable box is refused with the shared forward refusal shape — never a local upload', async () => {
  const machine = { ...reachableMachine(), health: 'unreachable' };
  const wire = hubDeps({ machine });
  let localRuns = 0;

  const { handled, res } = upload(
    `/api/mobile/attachments/upload?kind=image&filename=a.png&session_id=${SESSION_ID}`,
    wire.deps,
    () => { localRuns += 1; return 'local'; },
  );
  await handled;

  assert.equal(localRuns, 0, 'the hub must not store the bytes locally and hand the agent a dead path');
  assert.equal(res.status, 503);
  const body = res.json();
  assert.equal(body.ok, false);
  assert.equal(body.code, 'machine_unreachable');
  assert.equal(body.machine, BOX_ID);
  assert.equal(res.headers['Retry-After'], '2');
  // phone-hub-unreachable adds the reach facts to every refusal; its `path`
  // names WHICH reach path the hub looked on (the registry already said unreachable, so nothing was
  // dialled: `health_probe`). It is never a stored upload's file path the agent could open.
  assert.equal(body.path, 'health_probe', 'the refusal names the reach path, never a stored file path');
  assert.equal(String(body.path).includes('/'), false, 'a refusal never carries a file path');
  assert.equal(wire.fetchCalls.length, 0, 'an unreachable box is never dialled');
});

// ---------------------------------------------------------------------------------------------
// Wiring: the two source slices the tests pin
// ---------------------------------------------------------------------------------------------

test('BOTH phone upload URLs carry session_id when the composer\'s session has an id', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  const lines = source.split('\n');
  const start = lines.findIndex((line) => line.includes('async function uploadMobileAttachment('));
  assert.ok(start >= 0, 'uploadMobileAttachment must still exist in public/m/app.js');
  const end = lines.findIndex((line, index) => index > start && /^ {2}(async )?function /.test(line));
  const body = lines.slice(start, end > start ? end : start + 200);

  const sites = [];
  body.forEach((line, index) => {
    const match = /url: `\/api\/mobile\/attachments\/upload\?\$\{(\w+)\.toString\(\)\}`/.exec(line);
    if (match) sites.push({ index, paramsVar: match[1] });
  });
  assert.equal(sites.length, 2, 'the phone builds a URL for the initial try and for the normalized retry');

  for (const site of sites) {
    const window = body.slice(Math.max(0, site.index - 4), site.index).join('\n');
    const expected = new RegExp(`if \\(state\\.activeSession\\?\\.id\\) ${site.paramsVar}\\.set\\('session_id', String\\(state\\.activeSession\\.id\\)\\)`);
    assert.match(window, expected, `the URL built from ${site.paramsVar} must carry session_id — the session's bytes must live where the agent runs`);
  }
});

test('api-prompts.js dispatches the upload through serveMirrorOrLocal, keyed on the session_id query', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');
  const dispatch = /if \(p === '\/api\/mobile\/attachments\/upload' && m === 'POST'\) \{[\s\S]{0,600}?\n {2}\}/.exec(source);
  assert.ok(dispatch, 'the mobile attachment route must stay in handlePromptApi and now own a wrapped dispatch');
  assert.match(dispatch[0], /remoteSessionForward\.serveMirrorOrLocal\(req, res, url, url\.searchParams\.get\('session_id'\) \|\| '', \(r, s, u\) => handleUploadMobileAttachment\(r, s, u\)\)/,
    'a box-owned id is answered by the box; the local handler is the fall-through for every other id');
});
