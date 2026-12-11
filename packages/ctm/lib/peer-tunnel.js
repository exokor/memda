'use strict';

// The VIA
// side of the off-LAN peer tunnel — the one route every pool member serves so a member that can no
// longer reach a peer's LAN address can still reach that peer's own TLS listener through a member
// that can.
//
//   GET /api/hub-bridge/tunnel?target=<instanceId>          (WebSocket upgrade)
//   Content-Digest / Signature-Input / Signature            (lib/peer-identity.js, GET, empty body)
//
// WHAT IT IS. The via member verifies the caller's member-key signature (identity is the
// SIGNATURE, exactly the precedent that admits `POST /api/hub-bridge/peer`), resolves `target`
// to a LAN address it already trusts (ITSELF through `currentLanListeners()[0]`, or ANOTHER
// member's pinned LAN origin from that member's enabled machine row — never a caller-supplied
// host/port), opens one RAW TCP connection to that target's own LAN TLS listener, and splices bytes
// both ways. It terminates nothing: the client's TLS session, its SPKI pin and its pool bearer stay
// end-to-end with the target whatever path they rode. No inner byte and no header is ever logged.
//
// WHY THIS SHAPE. Adding `*.r.memda.sh` relay origins to each of the 13 LAN-only dialers was already
// tried (lib/member-dial-candidates.js) and is insufficient: a bare pool bearer arriving
// on the relay ingress is refused by lib/auth-context.js, correctly — the relay strips the
// one-hop `x-ctm-*` loop guard. The path must change UNDER TLS, not the URL above it, which is
// why the tunnel carries bytes and proves identity with a signature instead.
//
// RULES THIS FILE IS WRITTEN TO.
//   * The target is resolved ONLY from this box's own listener snapshot or the machine registry.
//     No query-string value ever becomes a host or a port, so SSRF is closed by construction.
//   * Bounded — 32 concurrent tunnels per caller (429 `tunnel_busy`), a 5 s connect deadline
//     (502 `tunnel_target_unreachable` BEFORE the upgrade completes), a 25 s ping with two misses.
//   * Exactly one log line per tunnel open and one per close; never the inner bytes or headers.
//   * Every dependency is injected (`deps`) so a test drives the whole route with fakes and a real
//     `ws` pair; `_defaultDeps()` is the production wiring, resolved lazily.

const net = require('node:net');
const { pipeline } = require('node:stream');

// The ONE private-LAN-host predicate, taken from lib/peer-transport.js (a dependency
// leaf) rather than re-implemented, so "is this host a LAN address" can never be answered two ways.
const { isPrivateLanHost } = require('./peer-transport');

// The ONE route literal, shared with the client path layer. lib/auth-context.js spells the
// same literal itself rather than requiring this module (it avoids the lib -> api-module edge its own
// `_isSignedPeerRoute` comment explains), so the two are pinned together by tests, not by an import.
const TUNNEL_PATH = '/api/hub-bridge/tunnel';
const TARGET_CONNECT_DEADLINE_MS = 5_000;
// Low-connectivity: the target
// connect follows the target machine's measured RTO (4 RTO, ceiling 20 s); the constant above stays
// the floor, so a LAN or flag-off connect is byte-identical to today.
const TUNNEL_CONNECT_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 20_000 });
const lqWiring = require('./link-quality-wiring');
const MAX_TUNNELS_PER_CALLER = 32;
const PING_INTERVAL_MS = 25_000;
const PING_MISSES = 2;

// The four pre-wire refusals, written as plain HTTP on the raw socket before any upgrade.
const REFUSAL = Object.freeze({
  UNAUTHORIZED: 'tunnel_unauthorized',
  TARGET_UNKNOWN: 'tunnel_target_unknown',
  BUSY: 'tunnel_busy',
  TARGET_UNREACHABLE: 'tunnel_target_unreachable',
});

const STATUS_TEXT = Object.freeze({
  401: 'Unauthorized',
  404: 'Not Found',
  429: 'Too Many Requests',
  502: 'Bad Gateway',
});

// callerId -> how many tunnels this caller currently holds open. Bounded by the caller count.
const _openByCaller = new Map();
// The lazy no-server WebSocketServer (mirrors lib/reach-links.js `_webSocketServer`).
let _wss = null;

// callerId -> the bytes this process has moved through that caller's CLOSED tunnels.
//
// The fleet-wide peer-traffic counter (lib/peer-traffic-accounting.js) has a CLOSED domain vocabulary —
// `control`, `health`, `catalog`, `terminal`, `history`, `assets`, `ctm-replica`, `brain-replica`,
// `conversation-replica`, `join` — and none of them is "tunnel/relay bytes"; its own comment says
// adding a domain is a protocol change, and its `jsonBytes` counts APPLICATION bytes (a tunnel's bytes
// are already-framed TLS). So this module keeps the total itself rather than invent a counter bucket it
// would share with an unrelated conversation.
const _tunnelBytesByCaller = new Map();

/**
 * The production `countBytes` sink: fold one closed tunnel's byte count into this caller's total.
 * NEVER throws — a caller id or a count it cannot read is simply not noted — so the close path it runs
 * on can never be broken by accounting.
 */
function _countTunnelBytes(callerId, bytes) {
  const id = String(callerId === undefined || callerId === null ? '' : callerId);
  const count = Number(bytes);
  if (!id || !Number.isFinite(count) || count <= 0) return;
  _tunnelBytesByCaller.set(id, (_tunnelBytesByCaller.get(id) || 0) + count);
}

/**
 * A COPY of the per-caller tunnel byte totals this process has closed — `{callerId: bytes}`.
 * Plain data: an id and a number, never a url, a host or a credential.
 *
 * @returns {Object<string, number>}
 */
function tunnelByteTotals() {
  const totals = {};
  for (const [callerId, bytes] of _tunnelBytesByCaller) {
    const count = Number(bytes) || 0;
    if (count > 0) totals[callerId] = count;
  }
  return totals;
}

// ----------------------------------------------------------------------------------------------
// small readers over the injected dependency set
// ----------------------------------------------------------------------------------------------

function _logger(deps) {
  const sink = deps && deps.logger;
  if (sink && typeof sink.info === 'function') return sink;
  return { info: () => {} };
}

function _now(deps) {
  return typeof deps.now === 'function' ? Number(deps.now()) || 0 : Date.now();
}

function _selfInstanceId(deps) {
  const source = deps.selfInstanceId;
  if (typeof source === 'function') {
    try {
      return String(source() || '');
    } catch {
      return ''; // expected: an unready identity names no self target (fail closed)
    }
  }
  return String(source || '');
}

function _lanListeners(deps) {
  const source = deps.lanListeners;
  if (typeof source === 'function') {
    try {
      const value = source();
      return Array.isArray(value) ? value : [];
    } catch {
      return []; // expected: an unreadable listener snapshot is "no self target" (fail closed)
    }
  }
  return Array.isArray(source) ? source : [];
}

function _machineRow(deps, id) {
  if (typeof deps.machineRow !== 'function') return null;
  try {
    const row = deps.machineRow(String(id || ''));
    return row && typeof row === 'object' ? row : null;
  } catch {
    return null; // expected: an unreadable registry admits no member (fail closed)
  }
}

function _webSocketServer(deps) {
  if (deps.wss) return deps.wss;
  if (!_wss) {
    const Impl = deps.WebSocketServer || require('ws').WebSocketServer;
    _wss = new Impl({ noServer: true, perMessageDeflate: false });
  }
  return _wss;
}

function _createWebSocketStream(deps) {
  return deps.createWebSocketStream || require('ws').createWebSocketStream;
}

// ----------------------------------------------------------------------------------------------
// target resolution (never a caller-supplied host or port)
// ----------------------------------------------------------------------------------------------

/** The path a url names, query and fragment stripped. */
function _pathOnly(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw);
  const cut = text.search(/[?#]/);
  return cut < 0 ? text : text.slice(0, cut);
}

/** One header, case-insensitively (Node lower-cases incoming names; a test may not). */
function _headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const direct = headers[name];
  if (direct !== undefined && direct !== null) return String(direct);
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      const value = headers[key];
      return value === undefined || value === null ? '' : String(value);
    }
  }
  return '';
}

/** The ONE digest comparison (lib/peer-sign.js, the leaf core), required lazily so this module stays inert. */
function _contentDigestMatches(declared, body) {
  try {
    return require('./peer-sign').contentDigestMatches(declared, body);
  } catch {
    return false; // expected: without the verifier nothing can be bound ⇒ refuse
  }
}

/** The `target` id in the request line's query, or '' — read from `req.url` itself (never a header). */
function _targetFromUrl(raw) {
  try {
    const url = new URL(String(raw === undefined || raw === null ? '' : raw), 'http://tunnel.invalid');
    return String(url.searchParams.get('target') || '');
  } catch {
    return ''; // expected: an unparsable request line names no member
  }
}

/** `{host, port}` for an https/wss (443) or http/ws (80) url, or null when it is not one. */
function _hostPort(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url));
  } catch {
    return null; // expected: an unparsable url is not a dialable LAN origin
  }
  const protocol = parsed.protocol;
  if (protocol !== 'https:' && protocol !== 'wss:' && protocol !== 'http:' && protocol !== 'ws:') return null;
  const host = parsed.hostname;
  if (!host) return null;
  const port = parsed.port ? Number(parsed.port) : (protocol === 'https:' || protocol === 'wss:' ? 443 : 80);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

/**
 * Resolve a `target` id to the LAN address this box will dial, or null when there is none.
 *
 *   * `target` == this machine -> its own current LAN listener (`currentLanListeners()[0]`).
 *   * `target` == another member -> that member's PINNED LAN origin (`row.lanTls.urls[0]`), else the
 *     row's own `url` ONLY when its host is a private LAN host (`isPrivateLanHost`) — a relay or
 *     public url is not a LAN listener, so a member reachable only that way resolves to null.
 *   * anything else (unknown id, a disabled row, no LAN origin, no self id, an empty target) -> null.
 *
 * @param {string} targetId
 * @param {object} deps the injected dependency set (see `_defaultDeps`)
 * @returns {{host:string, port:number}|null}
 */
function resolveTunnelTarget(targetId, deps = {}) {
  const id = String(targetId === undefined || targetId === null ? '' : targetId).trim();
  if (!id) return null;
  const self = _selfInstanceId(deps);
  if (self && id === self) {
    const listeners = _lanListeners(deps);
    for (const listener of listeners) {
      if (!listener || !listener.ip) continue;
      const port = Number(listener.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
      return { host: String(listener.ip), port };
    }
    return null; // no live LAN listener on this box yet — nothing to self-tunnel to
  }
  const row = _machineRow(deps, id);
  if (!row) return null;
  if (Number(row.enabled ?? 1) === 0) return null;
  const block = row.lanTls && typeof row.lanTls === 'object' ? row.lanTls : null;
  const pinned = block && Array.isArray(block.urls) ? block.urls.find((url) => typeof url === 'string' && url.trim()) : '';
  if (pinned) return _hostPort(pinned);
  const fallback = typeof row.url === 'string' ? row.url.trim() : '';
  if (!fallback) return null;
  const parsed = _hostPort(fallback);
  if (!parsed) return null;
  // The row's own `url` is the LAST resort, and only when it is a private-LAN host: a relay or public
  // url is not a LAN listener, so it is not a tunnel target.
  return isPrivateLanHost(parsed.host) ? parsed : null;
}

// ----------------------------------------------------------------------------------------------
// the pre-wire refusal and the caller bound
// ----------------------------------------------------------------------------------------------

function _refuse(socket, status, payload) {
  const body = JSON.stringify(payload || {});
  const head = `HTTP/1.1 ${status} ${STATUS_TEXT[status] || 'Error'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`;
  // end(), never write()+destroy(): over the relay the ingress socket is an in-process stream, and an
  // immediate destroy() dropped the queued refusal, so a ws client waited on a body that never came.
  // The socket is released once the bytes are handed
  // on ('finish'), or at once when the peer is already gone.
  try {
    socket.once('finish', () => _destroyQuietly(socket));
    socket.once('error', () => _destroyQuietly(socket));
    socket.end(head + body);
  } catch {
    _destroyQuietly(socket); // expected: a peer that already vanished owns nothing to answer
  }
}

function _destroyQuietly(...resources) {
  for (const resource of resources) {
    if (!resource || typeof resource.destroy !== 'function') continue;
    try {
      resource.destroy();
    } catch {
      // expected: a resource that is already gone throws nothing useful; destroying is best-effort.
    }
  }
}

function _acquireCaller(callerId) {
  const open = _openByCaller.get(callerId) || 0;
  if (open >= MAX_TUNNELS_PER_CALLER) return false;
  _openByCaller.set(callerId, open + 1);
  return true;
}

function _releaseCaller(callerId) {
  const open = _openByCaller.get(callerId) || 0;
  if (open <= 1) _openByCaller.delete(callerId);
  else _openByCaller.set(callerId, open - 1);
}

/**
 * The open-tunnel census this box
 * is currently serving — `{ open, byCaller }` from the SAME per-caller counter the 429 admission reads,
 * so a reader can never see a number admission disagrees with. Plain data: a caller id and a
 * count, never a url, a host or a credential.
 *
 * @returns {{open: number, byCaller: Object<string, number>}}
 */
function tunnelStatus() {
  let open = 0;
  const byCaller = {};
  for (const [callerId, count] of _openByCaller) {
    const n = Number(count) || 0;
    if (n <= 0) continue;
    open += n;
    byCaller[callerId] = n;
  }
  return { open, byCaller };
}

// ----------------------------------------------------------------------------------------------
// the route
// ----------------------------------------------------------------------------------------------

/**
 * Handle one HTTP upgrade request.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @param {Buffer} head
 * @param {object} deps { verifyRequest, keyFor, selfInstanceId, lanListeners, machineRow, netConnect,
 *                        WebSocketServer|wss, createWebSocketStream, logger, now, countBytes,
 *                        connectDeadlineMs }
 * @returns {boolean} true when this request was the tunnel route (handled or refused), false when it
 *          is not the tunnel route (the caller continues to the next upgrade handler).
 */
function handleTunnelUpgrade(req, socket, head, deps = {}) {
  if (_pathOnly(req && req.url) !== TUNNEL_PATH) return false;
  // A partial deps set (a direct call) is completed from the production wiring; an injected dep always
  // wins, so a test drives the route with fakes and nothing else.
  deps = _resolveDeps(deps);
  // The route is a GET upgrade. A non-GET request on this path is not the route this module
  // serves (`_isSignedTunnelRoute` is GET-only too), so it is left to the next handler.
  if (String((req && req.method) || '').toUpperCase() !== 'GET') return false;

  // Verify FIRST. An unsigned/stale/replayed/unknown-key caller is refused before this box
  // resolves (or reveals) any target, and no `netConnect` is ever attempted.
  //
  // Double verify = replay: this upgrade is authorized by the HTTP wall first
  // (`server/parts/11-authorize-ws.js` -> `resolveAuthContext` -> the pool-bearer branch of
  // lib/auth-context.js), which already proved THIS request object for the signed tunnel route and
  // recorded its nonce. Verifying the SAME object a second time would read its own nonce as a replay.
  // So the wall's proof is reused when the production reader exposes one; the injected `verifyRequest`
  // (a test's fake, or a request the wall never saw) still runs.
  const reused = typeof deps.proofForRequest === 'function' ? deps.proofForRequest(req) : null;
  const verified = (reused && reused.ok === true)
    ? reused
    : deps.verifyRequest({
      method: 'GET',
      // The path exactly as sent, INCLUDING the query string (the signature base strips
      // the query, so this is byte-for-byte the string the client signed over).
      path: String((req && req.url) || ''),
      headers: req && req.headers,
      body: '',
      keyFor: deps.keyFor,
      now: _now(deps),
    });
  if (!verified || verified.ok !== true) {
    _refuse(socket, 401, { error: REFUSAL.UNAUTHORIZED, code: String((verified && verified.code) || 'peer_sig_malformed') });
    return true;
  }
  // Body binding: the wall trusted the DECLARED `content-digest`; this route's
  // bytes are the empty upgrade body, so the declared digest must be the digest OF those bytes. On
  // the self-verify path `verifyRequest` already compared them; on the reused path this is the check.
  if (!_contentDigestMatches(_headerValue(req && req.headers, 'content-digest'), '')) {
    _refuse(socket, 401, { error: REFUSAL.UNAUTHORIZED, code: 'peer_digest_mismatch' });
    return true;
  }
  const callerId = String(verified.keyid || '');

  // Resolve the target from THIS box's own view of the fleet; a caller can name only an id.
  const targetId = _targetFromUrl(req && req.url);
  const target = resolveTunnelTarget(targetId, deps);
  if (!target) {
    _refuse(socket, 404, { error: REFUSAL.TARGET_UNKNOWN });
    return true;
  }

  // Bounded per caller. The count is taken at admission and released when the tunnel tears down.
  if (!_acquireCaller(callerId)) {
    _refuse(socket, 429, { error: REFUSAL.BUSY });
    return true;
  }

  _openTunnel({ req, socket, head, callerId, targetId, target, deps });
  return true;
}

/**
 * The advisory `x-ctm-peer-link` role, for the open
 * line only. It is never an auth input (proof is `peer-sign` + the caller row); a missing or blank
 * header reads as `unknown` rather than being guessed. Bounded so a hostile header cannot flood the log.
 */
function _tunnelPurpose(req) {
  const raw = _headerValue(req && req.headers, 'x-ctm-peer-link').trim();
  return raw ? raw.slice(0, 32) : 'unknown';
}

/** Connect to the target BEFORE completing the upgrade, then splice once the TCP side is up. */
function _openTunnel({ req, socket, head, callerId, targetId, target, deps }) {
  const startedAt = _now(deps);
  const purpose = _tunnelPurpose(req);
  // The target's own measured RTO stretches the connect budget; the constant is the
  // floor. An explicit `deps.connectDeadlineMs` (test seam) still wins.
  const deadlineMs = Number.isFinite(deps.connectDeadlineMs)
    ? Number(deps.connectDeadlineMs)
    : lqWiring.linkBudgetMs(targetId, TARGET_CONNECT_DEADLINE_MS, TUNNEL_CONNECT_BUDGET);
  let tcp = null;
  try {
    tcp = deps.netConnect(target.port, target.host);
  } catch {
    tcp = null; // expected: a throwing connect is the same as an unreachable target (refuse below)
  }
  if (!tcp) {
    _releaseCaller(callerId);
    _refuse(socket, 502, { error: REFUSAL.TARGET_UNREACHABLE });
    return;
  }

  let phase = 'connecting';
  let timer = null;
  const fail = () => {
    if (phase !== 'connecting') return;
    phase = 'refused';
    if (timer) clearTimeout(timer);
    tcp.removeListener('connect', onConnect);
    tcp.removeListener('error', fail);
    _destroyQuietly(tcp);
    _releaseCaller(callerId);
    // The target connect happens BEFORE `handleUpgrade`, so a dead target is a pre-wire failure
    // the client observes as an unexpected HTTP response and may fall through from.
    _refuse(socket, 502, { error: REFUSAL.TARGET_UNREACHABLE });
  };
  const onConnect = () => {
    if (phase !== 'connecting') return;
    phase = 'wired';
    if (timer) clearTimeout(timer);
    tcp.removeListener('error', fail);
    _splice({ req, socket, head, tcp, callerId, targetId, startedAt, purpose, deps });
  };

  /* deadline-exempt: target connect deadline (5 s) bounds a pre-upgrade TCP connect; no caller budget exists on an inbound upgrade */
  timer = setTimeout(fail, deadlineMs);
  if (typeof timer.unref === 'function') timer.unref();
  tcp.once('connect', onConnect);
  tcp.once('error', fail);
}

/** Complete the upgrade, then write the one open log line and splice the two byte streams. */
function _splice({ req, socket, head, tcp, callerId, targetId, startedAt, purpose, deps }) {
  let wss = null;
  try {
    wss = _webSocketServer(deps);
  } catch (error) {
    // REPORT: a missing `ws` implementation is a broken process, not a caller fault; report it and
    // refuse the upgrade rather than leaving the socket half-open.
    _logWarn(deps, `[peer-tunnel] websocket server unavailable: ${(error && error.message) || error}`);
  }
  if (!wss) {
    _destroyQuietly(tcp, socket);
    _releaseCaller(callerId);
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    _runTunnel({ ws, tcp, callerId, targetId, startedAt, purpose, deps });
  });
}

/** Splice one upgraded WebSocket and one TCP socket for the tunnel's lifetime. */
function _runTunnel({ ws, tcp, callerId, targetId, startedAt, purpose, deps }) {
  const log = _logger(deps);
  const createWebSocketStream = _createWebSocketStream(deps);
  const wsStream = createWebSocketStream(ws);
  let closed = false;
  let bytes = 0;
  let misses = 0;
  let pingTimer = null;

  const close = (reason) => {
    if (closed) return;
    closed = true;
    if (pingTimer) clearInterval(pingTimer);
    _releaseCaller(callerId);
    _destroyQuietly(tcp, wsStream, ws);
    const ms = Math.max(0, _now(deps) - startedAt);
    if (typeof log.info === 'function') {
      log.info(`[peer-tunnel] close caller=${callerId} target=${targetId} bytes=${bytes} ms=${ms} reason=${reason}`);
    }
    if (typeof deps.countBytes === 'function' && bytes > 0) {
      try {
        deps.countBytes(callerId, bytes);
      } catch (error) {
        // REPORT: a traffic-accounting failure must never break a live tunnel.
        _logWarn(deps, `[peer-tunnel] byte accounting failed: ${(error && error.message) || error}`);
      }
    }
  };

  // Count bytes as they flow, both directions. No payload is ever inspected or logged.
  tcp.on('data', (chunk) => { bytes += chunk.length; });
  wsStream.on('data', (chunk) => { bytes += chunk.length; });

  tcp.on('error', () => close('target_error'));
  wsStream.on('error', () => close('caller_error'));
  tcp.on('close', () => close('target_closed'));
  wsStream.on('close', () => close('caller_closed'));
  ws.on('error', () => close('caller_error'));
  ws.on('close', () => close('caller_closed'));

  // `pipeline` in both directions: either side ending tears the other down, and an error on one leg
  // destroys both (the `close` guard makes the resulting callbacks idempotent).
  pipeline(tcp, wsStream, () => close('target_closed'));
  pipeline(wsStream, tcp, () => close('caller_closed'));

  ws.on('pong', () => { misses = 0; });
  /* deadline-exempt: liveness ping (25 s x 2) for a long-lived tunnel, not a recovery wait */
  pingTimer = setInterval(() => {
    if (misses >= PING_MISSES) {
      try {
        ws.terminate();
      } catch {
        // expected: an already-closed socket terminates to a no-op; `close` releases the accounting.
      }
      close('ping_timeout');
      return;
    }
    misses += 1;
    try {
      ws.ping();
    } catch {
      // expected: a ping on a socket that just closed is not an error; the next pong/close settles it.
    }
  }, PING_INTERVAL_MS);
  if (typeof pingTimer.unref === 'function') pingTimer.unref();

  const purposeText = typeof purpose === 'string' && purpose ? purpose.slice(0, 32) : 'unknown';
  if (typeof log.info === 'function') log.info(`[peer-tunnel] open caller=${callerId} target=${targetId} purpose=${purposeText}`);
}

function _logWarn(deps, message) {
  const sink = deps && deps.logger;
  if (sink && typeof sink.warn === 'function') {
    try {
      sink.warn(message);
    } catch {
      // expected: a throwing logger must not break the tunnel it is trying to describe.
    }
  }
}

// ----------------------------------------------------------------------------------------------
// the server/init seam (08.js changes only the expression at each attach site)
// ----------------------------------------------------------------------------------------------

/**
 * Wrap the existing upgrade router ONCE so a tunnel upgrade is dispatched before the `/ws`
 * handler, and every other upgrade reaches it unchanged. The wrapper is applied to the primary
 * listeners, the reach app server and the LAN listener.
 *
 * @param {Function} handler the existing upgrade router (stateSync._handleWebSocketUpgrade)
 * @param {object} [deps] the injected dependency set (production wiring is the default)
 * @returns {Function} (req, socket, head) => boolean
 */
function wrapUpgradeHandler(handler, deps = {}) {
  const fallthrough = typeof handler === 'function' ? handler : () => {};
  const resolved = _resolveDeps(deps);
  return function peerTunnelUpgradeHandler(req, socket, head) {
    if (handleTunnelUpgrade(req, socket, head, resolved)) return true;
    return fallthrough(req, socket, head);
  };
}

// ----------------------------------------------------------------------------------------------
// production wiring (lazy: nothing is required until the wrapper actually handles a request)
// ----------------------------------------------------------------------------------------------

function _resolveDeps(overrides = {}) {
  const merged = { ..._defaultDeps(), ...(overrides && typeof overrides === 'object' ? overrides : {}) };
  if (typeof merged.now !== 'function') merged.now = Date.now;
  return merged;
}

function _defaultDeps() {
  return {
    verifyRequest: (input) => require('./peer-sign').verifyRequest(input),
    // The auth wall's own proof for THIS request object (see `handleTunnelUpgrade`).
    proofForRequest: (req) => require('./peer-sign').proofForRequest(req),
    // The caller-row lookup of lib/api/hub-bridge-peer.js, EXPORTED (never copied), so
    // the tunnel and the peer route can never disagree about which keyid is a current member.
    keyFor: (keyid) => require('./api/hub-bridge-peer').callerMemberKey(keyid),
    selfInstanceId: () => _cachedInstanceId(),
    lanListeners: () => require('./lan-listener').currentLanListeners(),
    machineRow: (id) => _registryRow(id),
    netConnect: (port, host) => net.connect(port, host),
    logger: console,
    now: Date.now,
    // The production byte sink — the close path calls it once with this tunnel's total. It is a
    // module-local total (see `_tunnelBytesByCaller`); `countBytes` stays an injectable dep so a test
    // can drive the close path with its own sink (and prove a THROWING sink never breaks a close).
    countBytes: (callerId, bytes) => _countTunnelBytes(callerId, bytes),
    // `connectDeadlineMs` is a TEST SEAM only — production resolves the budget per target from
    // that machine's measured RTO (with TARGET_CONNECT_DEADLINE_MS as the floor) in `_openTunnel`.
  };
}

function _cachedInstanceId() {
  try {
    return String(require('./instance-identity-access').getCachedInstanceId() || '');
  } catch {
    return ''; // expected: an unready identity names no self target (fail closed)
  }
}

/**
 * The machine registry row for an id — the SAME reader lib/api/hub-bridge-peer.js `_rows()` uses (the
 * owner-proxied read handle), so this module never opens the writer and never invents a second source
 * of truth for membership.
 */
function _registryRow(id) {
  let db = null;
  try {
    db = require('../db-owner-client');
  } catch {
    return null; // expected: no db module in this process — every row read fails closed
  }
  if (!db || typeof db.listMachineRows !== 'function') return null;
  let rows = null;
  try {
    rows = db.listMachineRows();
  } catch {
    return null; // expected: an unreadable registry is "no target", never a fallback
  }
  const wanted = String(id || '');
  return (Array.isArray(rows) ? rows : []).find((row) => String((row && row.instanceId) || '') === wanted) || null;
}

function _resetForTests() {
  _openByCaller.clear();
  _tunnelBytesByCaller.clear();
  _wss = null;
}

module.exports = {
  TUNNEL_PATH,
  TARGET_CONNECT_DEADLINE_MS,
  MAX_TUNNELS_PER_CALLER,
  PING_INTERVAL_MS,
  PING_MISSES,
  REFUSAL,
  handleTunnelUpgrade,
  resolveTunnelTarget,
  wrapUpgradeHandler,
  tunnelStatus,
  // The per-caller tunnel byte totals this process has closed (`{callerId: bytes}`).
  tunnelByteTotals,
  _resetForTests,
};
