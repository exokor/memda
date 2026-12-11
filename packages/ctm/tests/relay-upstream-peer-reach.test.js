'use strict';

// The SENDER-derived half of the box-view-refused fix.
//
// The box's WS rule table (lib/auth-rules/init/01.js) is a hand-maintained allowlist of the message
// types a peer-control bearer may send. tests/peer-control-auth.test.js checks that allowlist against
// a hand-maintained vocabulary; both sides could be stale in the SAME direction and the drift would
// be invisible. The incident was exactly that: `view` and `client-info` were classified
// viewer-local (never forwarded) and the box refused every one of them with
// `ws_auth deny insufficient_scope` on every one of them.
//
// So this file derives its expectation from the SENDER: it drives the REAL relay module
// (lib/remote-machine-link.js, injectable deps — the same harness style as
// tests/remote-machine-link-view-intercept.test.js) through
//   (1) a box `hello` on a hub-socket viewer link   -> the hub answers its peer `client-info`,
//   (2) the FIRST `view` of a mirror session        -> the link attaches + asks for a keyframe,
//   (3) a full-set `view` that DROPS that session   -> the link writes the empty declaration,
//   (4) one frame of EVERY member of RELAY_TYPES    -> whatever the link actually forwards verbatim,
// captures every `type` the link wrote upstream, and requires each one to be admitted for a REAL
// peer-control principal by lib/auth-rules' own table — or to be listed in
// PRE_AUTH_UPSTREAM_TYPES (lib/remote-machine-link-helpers.js) with a comment saying where the box
// handles it before authorization. Hermetic: an injected WebSocket, injected timers (no real sleep)
// and an injected mirror lookup, so this file never loads db.js / server.js and opens no socket.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const link = require('../lib/remote-machine-link');
const { RELAY_TYPES, PRE_AUTH_UPSTREAM_TYPES } = require('../lib/remote-machine-link-helpers');
const { getWsAuthRule, authorize } = require('../lib/auth-rules');
const { resolveAuthContext } = require('../lib/auth-context');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { NON_PEER_CONTROL_WS_TYPES, PEER_CONTROL_WS_TYPES } = require('./helpers/peer-control-vocabulary');

const M = 'box-instance-peer-reach';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

const PEER_ID = 'hub-laptop';
const PEER_TOKEN = 'peer-bearer';
// The same two env/header shapes tests/peer-control-auth.test.js uses (lib/auth-context.js
// parseSyncPeerTokens) — no new env var, no new secret.
const PEER_ENV = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [PEER_ID]: PEER_TOKEN }) };
// The relay leg: the box sees the SSH forward on 127.0.0.1 with the tunnel's forwarding markers,
// which is exactly the shape packages/shared/request-provenance.js refuses to call loopback.
const RELAY_MARKERS = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' };

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closed = false;
    FakeBoxSocket.instances.push(this);
  }

  send(raw) { this.sent.push(JSON.parse(raw)); }

  ping() {}

  close() { this.closed = true; this.emit('close'); }

  terminate() {}

  /** Drive the BOX's own handshake, exactly like a real box does. */
  hello() { this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'e1' } }))); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

function timerHarness() {
  let seq = 0;
  const timeouts = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    setIntervalFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearIntervalFn: (id) => { timeouts.delete(id); },
  };
}

let _ctxSeq = 0;
/** A hub browser socket ctx — a plain viewer, never a peer socket (the one-hop guard). */
function fakeCtx(id = 'tab-1') {
  _ctxSeq += 1;
  const frames = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.clientId = `client-${id}`;
  ws.socketGeneration = _ctxSeq;
  ws.bufferedAmount = 0;
  ws.send = (payload) => { frames.push(JSON.parse(payload)); };
  return { id, frames, ctx: { ws, send: (payload) => frames.push(JSON.parse(payload)) }, ws };
}

/** `A`/`B` are mirrors on M; `L` is a LOCAL session (no mirror). */
function makeDeps() {
  const mirrors = new Map([
    ['A', { machineInstanceId: M, machineName: 'Box Alpha' }],
    ['B', { machineInstanceId: M, machineName: 'Box Alpha' }],
  ]);
  return {
    env: { CTM_INSTANCE_TAG: 'ctm-hub' },
    random: () => 0.5,
    WebSocket: FakeBoxSocket,
    authHeaders: () => HUB_PEER,
    machineRow: (id) => (id === M
      ? { instanceId: id, displayName: 'Box', url: BOX_URL, enabled: true, health: 'reachable' }
      : null),
    mirrorFor: (id) => mirrors.get(id) || null,
    log: { warn() {} },
    // The hello note the real handshake fires: a no-op here, so no test ever reaches machine-registry
    // (which would pull a db client into a unit test).
    noteLinkHello: () => Promise.resolve(),
    notePlannedRestartEnded: () => Promise.resolve(),
    // A relayed `kill` triggers a hub-local catalog refresh (lib/remote-machine-catalog.fetchCatalog).
    // That is a hub-side read, not part of the upstream lane this file measures, and its production
    // default would dial a real socket — so it is a no-op here.
    onRelayedKill: () => {},
    ...timerHarness(),
  };
}

/** The peer principal, minted by the REAL resolver (never a hand-built scope Set). */
function getAuthToken(req, url) {
  const header = String(req?.headers?.authorization || '');
  const bearer = /^bearer\s+(\S+)/i.exec(header);
  if (bearer) return bearer[1];
  return url?.searchParams?.get('token') || null;
}

function peerPrincipal() {
  return resolveAuthContext({
    method: 'GET',
    url: '/ws',
    headers: {
      host: 'box.example:3456',
      ...RELAY_MARKERS,
      authorization: `Bearer ${PEER_TOKEN}`,
      'x-ctm-sync-peer': PEER_ID,
    },
    socket: { remoteAddress: '127.0.0.1' },
  }, new URL('http://box.example:3456/ws'), {
    config: {}, env: PEER_ENV, getAuthToken, isLocalhost: isLoopbackRequest,
  });
}

beforeEach(() => {
  FakeBoxSocket.reset();
  link._resetForTests();
});

test('relay upstream frames: every type the link writes is admitted for a peer-control principal', () => {
  const deps = makeDeps();
  // type -> the scenarios that wrote it, so a failure names BOTH the type and where it came from.
  const written = new Map();
  const capture = (label, socket, from) => {
    for (const frame of socket.sent.slice(from)) {
      const type = frame && frame.type;
      if (!written.has(type)) written.set(type, []);
      written.get(type).push(label);
    }
  };

  // (1) A hub browser declares a mirror session: the relay dials THIS socket's viewer link, and the
  // box's `hello` makes the hub answer with its own peer `client-info` (lib/remote-machine-link.js
  // `_onHello` -> remoteMachineCreate.peerClientInfoFrame).
  const tab = fakeCtx('tab-1');
  assert.equal(link.interceptRelay(tab.ctx, { type: 'wake', id: 'B' }, deps), true,
    'a mirror frame must dial the socket viewer link');
  const socket = FakeBoxSocket.last();
  assert.ok(socket, 'the relay must have dialled an upstream socket');
  let mark = socket.sent.length;
  socket.hello();
  capture('box-hello', socket, mark);

  // (2) The FIRST `view` of a mirror session: the link registers the viewer and asks the box for the
  // session (attach + keyframe-req), then writes the declaration.
  mark = socket.sent.length;
  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps), true,
    'a full-set view naming only mirrors is relayed');
  capture('first-view', socket, mark);

  // (3) A full-set `view` that DROPS it — the "switched away" frame. `ids: []` is a real declaration
  // the box reconciles against, so the link writes it (reason 'hub-view').
  mark = socket.sent.length;
  link.interceptRelay(tab.ctx, { type: 'view', ids: [], activeId: null }, deps);
  capture('view-dropped', socket, mark);

  // (4) One frame of every member of RELAY_TYPES, for a mirror id.
  assert.ok(RELAY_TYPES instanceof Set && RELAY_TYPES.size > 0, 'RELAY_TYPES must be a non-empty Set');
  for (const type of RELAY_TYPES) {
    mark = socket.sent.length;
    const msg = type === 'view' ? { type, ids: ['A'], activeId: 'A' } : { type, id: 'A' };
    link.interceptRelay(tab.ctx, msg, deps);
    capture(`relay-type:${type}`, socket, mark);
  }

  const captured = [...written.keys()].filter((t) => typeof t === 'string').sort();
  const where = (type) => `${type} (written by ${[...new Set(written.get(type))].join(', ')})`;

  // The capture is not vacuous, and it really contains the two types this fix was about.
  assert.ok(captured.length > 0, 'the relay wrote nothing upstream — the harness did not drive it');
  for (const type of ['client-info', 'view', 'attach', 'keyframe-req']) {
    assert.ok(captured.includes(type), `the drive must capture ${type}; captured: ${captured.join(', ')}`);
  }

  // ---- the contract ---------------------------------------------------------
  // The principal is the real one: the peer bearer resolved by lib/auth-context.js.
  const peer = peerPrincipal();
  assert.equal(peer.authenticated, true, 'the peer bearer must authenticate');
  assert.equal(peer.source, 'sync-peer-token', 'the peer bearer is the sync peer credential');
  assert.equal(peer.isLoopback, false, 'the relay shape is never loopback');
  assert.deepEqual([...peer.scopes].sort(), ['peer-control', 'sync'], 'the peer holds the peer-control capability');

  const admitted = (type, rule) => authorize(peer, rule, { enforceStepUp: true }).ok === true;
  const preAuth = new Set(PRE_AUTH_UPSTREAM_TYPES);
  const refused = [];
  const missingRule = [];
  for (const type of captured) {
    if (preAuth.has(type)) continue; // the box handles it before authorization — see the list's comments
    const rule = getWsAuthRule(type);
    if (!rule) { missingRule.push(where(type)); continue; }
    if (!admitted(type, rule)) refused.push(where(type));
  }
  assert.deepEqual(missingRule, [],
    'every type the relay writes upstream must have a WS rule row on the box, or the relay is refused outright');
  assert.deepEqual(refused, [],
    'every type the relay writes upstream must be admitted for a peer-control principal (a `rule(...)` row '
    + "answers `auth-error{code:'insufficient_scope'}` and the frame is lost)");

  // The same fact, stated against the vocabulary the other tests are built on: nothing the SENDER
  // actually writes may be classified as NON-peer. This is the cross-check that would have caught the
  // drift on its own.
  const misclassified = captured.filter((type) => NON_PEER_CONTROL_WS_TYPES.includes(type)).map(where);
  assert.deepEqual(misclassified, [],
    'a type the relay writes upstream is classified NON_PEER_CONTROL_WS_TYPES — one of the two lists is stale');

  // Point (4) must have exercised the whole closed set: every RELAY_TYPES member except `detach`
  // (which the link translates into viewer bookkeeping and never writes upstream) reached the box.
  const notWritten = [...RELAY_TYPES].filter((type) => !captured.includes(type) && type !== 'detach');
  assert.deepEqual(notWritten, [],
    'every RELAY_TYPES member except `detach` must cross the hop for a mirror id');
  assert.equal(captured.includes('detach'), false,
    '`detach` is translated by the link (releaseViewer) and must never be written upstream');
  // ...and the peer-control vocabulary agrees with the sender about all of it.
  assert.ok(PEER_CONTROL_WS_TYPES.includes('view') && PEER_CONTROL_WS_TYPES.includes('client-info'),
    'the relay writes `view`/`client-info` upstream, so both are peer-control types');
});
