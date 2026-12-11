'use strict';

// Reach ingress — the H side ("the granting, outbound-only machine") of a reverse
// reach link. Machine B sends ordinary HTTP/1.1 and WebSocket traffic to H over an
// HTTP/2 (h2c) session that rides inside a WebSocket H dialed to B. On H every
// HTTP/2 `CONNECT` stream becomes one connection on H's ordinary `http.Server`,
// marked so it can never be classified as loopback
//
//
// Leaf module: node built-ins only (`http2` may be injected by the caller/tests).
// It must never require anything under `ctm-relay/` or `lib/relay-*`.
//
// Two pitfalls are load-bearing here:
//
// Pitfall A — wrap the WebSocket SYNCHRONOUSLY at construction. The caller that
//   dials the WebSocket must call
//   `ws.createWebSocketStream(ws)` *before* `'open'`, in the same tick the
//   `WebSocket` is constructed. B writes its HTTP/2 preface the moment it accepts
//   the upgrade, so a wrapper created after `'open'` loses those bytes and B sees
//   `GOAWAY` code 2. This module never creates the wrapper: it consumes the
//   already-wrapped duplex handed to `serveLink`.
//
// Pitfall B — never hand an `Http2Stream` to `http.Server.emit('connection', …)`.
//   Node's HTTP server takes a native fast path for stream-like objects and the
//   peer then receives zero-filled bytes ("Response does not match the HTTP/1.1
//   protocol"). Every CONNECT stream is wrapped in the plain JS `Duplex` below.

const { Duplex } = require('node:stream');
const crypto = require('node:crypto');

// The mark, read through the global symbol registry so `packages/shared/` can check it
// without requiring this file (same pattern as RELAY_INGRESS).
const REACH_INGRESS = Symbol.for('ctm.ingress.reach');

// Matches the relay's MAX_STREAMS_PER_TUNNEL precedent (ctm-relay/lib/protocol.js).
const MAX_CONCURRENT_STREAMS = 512;

// The per-uplink-connection identity.
// 16 random bytes, minted once per `serveLink` call — i.e. once per authenticated uplink connection
// fresh on every reconnect, never on the wire. `lib/owner-asks.js` binds a decide token to it and
// `lib/owner-asks-decide.js` compares it against the request's own ingress mark.
const LINK_INSTANCE_BYTES = 16;

// The process-level "this uplink connection closed" bus. `serveLink` `close` is the
// ONE teardown path on the dialing machine, so a subscriber here learns about a
// disconnect, a replaced dial and a revoked grant alike, with no new transport and nothing on the wire.
// A leaf module owns it (node built-ins only) because both the dialer and the token store already
// depend on this file, so no lib→lib edge is added.
const linkCloseListeners = new Set();

/** Subscribe to uplink-connection close; returns an unsubscribe. A bad listener is a no-op. */
function onLinkClose(listener) {
  if (typeof listener !== 'function') return () => {};
  linkCloseListeners.add(listener);
  return () => linkCloseListeners.delete(listener);
}

/** Fire the close bus for one link instance id. Best-effort: a throwing subscriber never breaks teardown. */
function _emitLinkClose(linkInstanceId) {
  const id = String(linkInstanceId || '');
  if (!id) return;
  for (const listener of [...linkCloseListeners]) {
    try {
      listener(id);
    } catch { /* expected: one subscriber's fault must never abort a session teardown */ }
  }
}

/**
 * A plain JS Duplex forwarding to/from an `Http2Stream` (pitfall B). Backpressure:
 * pause the stream when `push()` returns false, resume in `read()`. `write` →
 * `stream.write(chunk, enc, cb)`; `final` → `stream.end()`; `destroy(err)` destroys
 * the stream. The stream's `'end'` pushes EOF; its `'close'` destroys the duplex.
 *
 * @param {import('node:http2').ServerHttp2Stream} stream
 * @returns {Duplex}
 */
function plainDuplex(stream) {
  const duplex = new Duplex({
    read() { stream.resume(); },
    write(chunk, enc, cb) { stream.write(chunk, enc, cb); },
    final(cb) { stream.end(); cb(); },
    destroy(err, cb) { stream.destroy(err); cb(err); },
  });
  stream.on('data', (chunk) => { if (!duplex.push(chunk)) stream.pause(); });
  stream.on('end', () => duplex.push(null));
  stream.on('close', () => duplex.destroy());
  return duplex;
}

/**
 * Serve one reach link: run an h2c server session over `duplex` (already wrapped at
 * WebSocket construction — pitfall A). Every `CONNECT` stream responds 200, is
 * wrapped with `plainDuplex`, marked `conn[REACH_INGRESS] = { linkId, grantId }` and
 * emitted into `httpServer`; any other stream responds 405 and ends.
 *
 * @param {object} options
 * @param {Duplex} options.duplex              the h2 byte stream (WebSocket-backed)
 * @param {import('node:http').Server} options.httpServer  H's app server (never listens on TCP)
 * @param {string} options.linkId
 * @param {string} options.grantId
 * @param {object} [options.http2]             injected `node:http2` (tests)
 * @param {(linkInstanceId: string) => void} [options.onClosed] called exactly once when this link's
 *   `close()` runs; when omitted, the process-level `onLinkClose` bus (`_emitLinkClose`) is fired
 * @returns {{ session: import('node:http2').ServerHttp2Session|null, linkInstanceId: string, close(code?: number, reason?: string): void }}
 */
function serveLink({ duplex, httpServer, linkId, grantId, http2 = require('node:http2'), onClosed = null }) {
  const h2 = http2.createServer({ settings: { maxConcurrentStreams: MAX_CONCURRENT_STREAMS } });
  const streams = new Set();
  let session = null;
  // the per-connection identity, minted HERE (once per serveLink call, i.e. once per dial).
  const linkInstanceId = crypto.randomBytes(LINK_INSTANCE_BYTES).toString('hex');
  let closed = false;

  h2.on('session', (session_) => {
    session = session_;
    // A reach session dies with the WebSocket that carries it, and an unhandled
    // 'error' on an Http2Session would take the host down. Liveness is owned by
    // whoever dialed the WebSocket and by close() below; the mark of a
    // dead link is the session's 'close'.
    session_.on('error', () => { /* expected: transport teardown; the caller observes 'close' */ });
  });
  h2.on('sessionError', () => { /* expected: transport teardown; the caller observes 'close' */ });

  h2.on('stream', (stream, headers) => {
    streams.add(stream);
    stream.on('close', () => streams.delete(stream));
    stream.on('error', () => { /* expected: peer reset; the wrapped duplex is destroyed by 'close' */ });
    if (headers[':method'] !== 'CONNECT') { stream.respond({ ':status': 405 }); stream.end(); return; }
    stream.respond({ ':status': 200 });
    const conn = plainDuplex(stream);
    conn[REACH_INGRESS] = Object.freeze({ linkId, grantId, linkInstanceId });
    httpServer.emit('connection', conn);
  });

  // The 'session' event is emitted synchronously from here, so `session` is set
  // before this function returns; the getter below keeps callers honest if that
  // ever changes.
  h2.emit('connection', duplex);

  /**
   * Destroy the session and every live stream in the same tick. `code`/`reason`
   * are for the caller's logs only (the dialer owns the WebSocket and its close
   * handshake): no WS close code is sent from here.
   *
   * `duplex` is NOT destroyed here: `session.destroy()` tears down the socket it
   * was built over (this duplex) itself, and destroying it out from under the
   * session's in-flight GOAWAY/RST_STREAM frames trips a Node internal assertion
   * (JSStreamSocket.doWrite). Whoever dialed the WebSocket still sees its 'close'.
   *
   * The once-only `onClosed(linkInstanceId)` notification rides HERE — the one
   * teardown path — so a token store bound to this connection is invalidated on every kind of
   * teardown (ws close, ping timeout, explicit close, reconnect replacing the dial).
   */
  function close(code, reason) {
    if (closed) return;
    closed = true;
    for (const stream of streams) stream.destroy();
    streams.clear();
    if (session) {
      if (!session.destroyed) session.destroy();
    } else if (!duplex.destroyed) {
      duplex.destroy(); // no session was ever created (the duplex never carried a preface)
    }
    if (typeof onClosed === 'function') {
      try {
        onClosed(linkInstanceId);
      } catch { /* expected: a subscriber's fault must never abort the session teardown */ }
    } else {
      _emitLinkClose(linkInstanceId);
    }
  }

  return { get session() { return session; }, linkInstanceId, close };
}

/**
 * The reach ingress record of a request, or null — the mark `serveLink` sets on
 * every CONNECT-born connection.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {{ linkId: string, grantId: string, linkInstanceId: string }|null}
 */
function reachIngressOf(req) {
  return req?.socket?.[REACH_INGRESS] || null;
}

// The link id this machine's OWN pool
// uplink (lib/pool-uplink.js) serves its sessions under. lib/auth-context.js compares an ingress mark's
// linkId with it to call a reach link a `pool` link; it lives here, beside the mark it is compared with,
// so the auth module reads it without loading the dial loop.
const POOL_LINK_ID = 'pool-uplink';

module.exports = {
  MAX_CONCURRENT_STREAMS,
  LINK_INSTANCE_BYTES,
  POOL_LINK_ID,
  REACH_INGRESS,
  onLinkClose,
  plainDuplex,
  reachIngressOf,
  serveLink,
  _emitLinkClose,
};
