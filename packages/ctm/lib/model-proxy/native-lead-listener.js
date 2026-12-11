'use strict';

// The certificate-bound ingress of a native Claude lead, inside the EXISTING proxy child.
//
// What this module is: one cohesive controller for the second, strict-HTTPS loopback listener at the
// proxy's configured HTTP port + 1. It owns exactly three things —
//   * single-flight initialization: the local authority is loaded lazily, only when an `mtls-v1`
//     registration asks for it, so legacy traffic never loads a CA and never starts a TLS listener;
//   * ingress: the presented client certificate is authenticated (encrypted socket, authorized chain,
//     currently-valid leaf, SHA-256 DER fingerprint) and resolved to a LIVE registry entry on EVERY
//     request — including a reused keep-alive connection, a TLS session resumption, and a connection
//     opened before the owner was revoked;
//   * lifecycle: the sockets it owns, the startup race, and close.
//
// What it is NOT: it mints nothing (no CA, no leaf, no port choice), it never disables trust, it never
// puts PEM, a key, a path or a caller value into a DTO, a log line or a status surface, and it makes no
// routing or authorization-policy decision beyond "this certificate is the one the live registry bound
// to this native owner". Routing, worker-alias selection, budgets and usage all stay in the shared
// pipeline the host callback hands it to (do not clone or replace those business rules).
//
// ORDERING, twice, on purpose:
//   * the certificate/owner check happens BEFORE the body is read, and the request target is parsed from
//     the RAW `req.url` through the pure endpoint parser, so nothing is normalized, decoded or forwarded
//     before authorization;
//   * the live registry is re-read per request, so an owner revoked while a connection is still open
//     stops authorizing on its very next request (there is no connection-scoped grant).

const crypto = require('node:crypto');
const https = require('node:https');
const path = require('node:path');

const tokens = require('./tokens');
const routes = require('./routes');
const { parseNativeLeadRequestUrl } = require('../native-lead-endpoint');
const { loadNativeLeadAuthority, LOOPBACK_ADDRESS } = require('../native-lead-tls');

const MAX_TCP_PORT = 65535;
// The provider thread id the CLI supplies. It is an ASSERTION to be checked against the registry, never
// an identity: a header can never choose which owner a request belongs to.
const PROVIDER_THREAD_HEADER = 'x-claude-code-session-id';

// Static, bounded codes. A caller of ensureReady()/close() sees one of these and nothing else — no path,
// no PEM, no errno text.
const NATIVE_LEAD_LISTENER_CODES = Object.freeze({
  INPUT_INVALID: 'native_lead_listener_input_invalid',
  PORT_UNAVAILABLE: 'native_lead_listener_port_unavailable',
  AUTHORITY_UNAVAILABLE: 'native_lead_listener_authority_unavailable',
  CLOSED: 'native_lead_listener_closed',
});

class NativeLeadListenerError extends Error {
  /**
   * @param {string} code one of NATIVE_LEAD_LISTENER_CODES (unchanged contract: `err.code` is exactly it)
   * @param {{cause?:Error, port?:number}} [detail] the OS cause of a failed bind and the port it
   *   was attempted on, when the caller has one. Reporting only — it never changes `code`, the sticky
   *   failure or the no-retry rule; it only makes the refusal name the errno (EADDRINUSE, EACCES, ...)
   *   and the port, so a holder can be identified.
   */
  constructor(code, { cause, port } = {}) {
    const syscallCode = cause && typeof cause.code === 'string' ? cause.code : undefined;
    super(syscallCode
      ? `native lead listener failed: ${code} (${syscallCode} ${LOOPBACK_ADDRESS}:${port})`
      : `native lead listener failed: ${code}`);
    this.name = 'NativeLeadListenerError';
    this.code = code;
    // Only a caller that supplied the OS cause gets these fields: the single-argument form is byte for
    // byte today's error (no new own properties), so an existing `deepEqual`-style assertion still holds.
    if (cause !== undefined) {
      this.syscallCode = syscallCode;
      this.port = port;
      this.cause = cause;
    }
  }
}

function _fail(code) {
  throw new NativeLeadListenerError(code);
}

function _isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

// The peer certificate's SHA-256 DER digest, or null when this socket is not an authorized encrypted
// connection with a currently-valid peer certificate. `rejectUnauthorized: true` already refused an
// untrusted chain, so the only way to reach the null branch is a socket that never completed a
// handshake — and the explicit validity check below keeps the "current validity" requirement true even
// on a session-resumed connection, where the chain is not re-verified per request.
function _peerCertificateFingerprint(socket) {
  if (!socket || socket.encrypted !== true || socket.authorized !== true) return null;
  let peer;
  try {
    peer = socket.getPeerCertificate(true);
  } catch {
    return null;
  }
  if (!peer || !peer.raw || peer.raw.length === 0) return null;
  let certificate;
  try {
    certificate = new crypto.X509Certificate(peer.raw);
  } catch {
    return null;
  }
  const notBefore = Date.parse(certificate.validFrom);
  const notAfter = Date.parse(certificate.validTo);
  const now = Date.now();
  if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter)) return null;
  if (now < notBefore || now > notAfter) return null;
  return crypto.createHash('sha256').update(peer.raw).digest('hex');
}

function _deny(res, status, code) {
  if (res.writableEnded || res.headersSent) return;
  // One line, the finite reason code only — never the certificate, header value or path that
  // caused the refusal, and never the body this connection never got to send.
  console.log(`[model-proxy] refused status=${status} reason=${code}`);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', code, message: code } }));
}

/**
 * Create the native lead listener controller.
 *
 * @param {object} input
 * @param {number} input.httpPort the ACTUAL bound port of the proxy's HTTP server
 *   (`server.address().port`, never the requested/configured one): the native port is that plus one,
 *   so a fixture that leases a port pair stays coherent and no alternate port is ever chosen.
 * @param {string} input.dataDir the canonical data directory captured once at proxy.start()
 * @param {Function} [input.loadAuthority] defaults to the unowned `loadNativeLeadAuthority({dataDir})`
 * @param {Function} input.onAuthorizedRequest the host callback into the shared routing pipeline,
 *   invoked as `(req, res, {token, binding, suffix, query, fingerprint})` after authorization
 */
function createNativeLeadListener({ httpPort, dataDir, loadAuthority, onAuthorizedRequest, streamAccounting, inheritedHandle = null } = {}) {
  // Static refusals, before anything can bind. A port whose successor is not a TCP port is refused
  // rather than renumbered (a collision fails this transport explicitly; it never strands an
  // adopted host on a port nobody recorded).
  if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > MAX_TCP_PORT - 1) {
    _fail(NATIVE_LEAD_LISTENER_CODES.INPUT_INVALID);
  }
  if (!_isNonEmptyString(dataDir) || !path.isAbsolute(dataDir)) {
    _fail(NATIVE_LEAD_LISTENER_CODES.INPUT_INVALID);
  }
  if (typeof onAuthorizedRequest !== 'function') {
    _fail(NATIVE_LEAD_LISTENER_CODES.INPUT_INVALID);
  }
  const authorityLoader = typeof loadAuthority === 'function'
    ? loadAuthority
    : ({ dataDir: dir }) => loadNativeLeadAuthority({ dataDir: dir });
  const canonicalDataDir = path.resolve(dataDir);
  const nativePort = httpPort + 1;

  let _closed = false;
  let _admissionClosed = false;
  let _readyPromise = null;
  let _closePromise = null;
  let _server = null;
  let _authorityFingerprint = '';
  const _sockets = new Set();

  function _closedError() {
    return new NativeLeadListenerError(NATIVE_LEAD_LISTENER_CODES.CLOSED);
  }

  function _track(socket) {
    if (!socket) return;
    _sockets.add(socket);
    socket.on('close', () => _sockets.delete(socket));
    socket.on('error', () => { /* REPORT: a peer that vanished mid-handshake owns no state here; the close handler reaps the socket. */ });
  }

  async function _handleRequest(req, res) {
    // Everything below happens BEFORE the body exists. An unauthorized peer therefore never causes a
    // byte of caller payload to be buffered, never reaches the registry's routing rules and never
    // touches the keychain-bearing legacy path.
    if (_closed) {
      _deny(res, 503, NATIVE_LEAD_LISTENER_CODES.CLOSED);
      return;
    }
    const fingerprint = _peerCertificateFingerprint(req.socket);
    if (!fingerprint) {
      _deny(res, 401, 'native_certificate_untrusted');
      return;
    }
    // Per-request live resolution: a keep-alive connection, a resumed session and a connection opened
    // before a revoke all land here on every single request.
    const token = tokens.leadTokenForNativeCertificate(fingerprint);
    if (!token) {
      _deny(res, 401, 'native_owner_unknown');
      return;
    }
    const binding = tokens.leadTokenBinding(token);
    if (!binding || binding.purpose !== 'native-claude-passthrough'
        || binding.nativeTransport !== tokens.NATIVE_TRANSPORT_MTLS
        || binding.nativeCertFingerprint !== fingerprint
        || !_isNonEmptyString(binding.nativeSettingsRef)) {
      // A legacy-bearer owner that somehow presents a trusted synthetic certificate is refused here: the
      // carrier is part of identity, so a certificate cannot promote an owner onto this lane.
      _deny(res, 401, 'native_carrier_mismatch');
      return;
    }
    const parsed = parseNativeLeadRequestUrl(req.url);
    if (parsed.kind !== 'native') {
      // `_health`, `_admin`, an encoded spelling of the reserved namespace and any non-native path are all
      // "not this listener": refused here rather than forwarded anywhere.
      _deny(res, 404, 'native_endpoint_invalid');
      return;
    }
    const suppliedThread = req.headers[PROVIDER_THREAD_HEADER];
    if (suppliedThread !== undefined && String(suppliedThread) !== binding.providerThreadId) {
      // A supplied thread id is checked against the registry entry; it never chooses one.
      _deny(res, 403, 'native_thread_mismatch');
      return;
    }
    const authorized = tokens.authorizeNativeLeadRequest(token, {
      alias: routes.ANTHROPIC_OAUTH_ALIAS,
      harness: 'claude-code',
      processGeneration: binding.processGeneration,
      ctmSessionId: binding.ctmSessionId,
      providerThreadId: binding.providerThreadId,
    });
    if (!authorized.ok) {
      _deny(res, 401, 'native_owner_unauthorized');
      return;
    }
    try {
      await onAuthorizedRequest(req, res, {
        token,
        binding,
        suffix: parsed.suffix,
        query: parsed.query,
        fingerprint,
      });
    } catch {
      if (!res.headersSent && !res.writableEnded) _deny(res, 500, 'native_lead_request_failed');
      else {
        try { res.destroy(); } catch { /* expected: the response is already unusable; nothing left to release. */ }
      }
    }
  }

  async function _start() {
    let authority;
    try {
      authority = await authorityLoader({ dataDir: canonicalDataDir });
    } catch {
      _fail(NATIVE_LEAD_LISTENER_CODES.AUTHORITY_UNAVAILABLE);
    }
    // A close that landed while the authority was loading wins: no listener is created after close, so a
    // shutdown cannot leave an orphan bound to this port.
    if (_closed || _admissionClosed) _fail(NATIVE_LEAD_LISTENER_CODES.CLOSED);
    if (!authority || !_isNonEmptyString(authority.serverCertPem) || !_isNonEmptyString(authority.serverKeyPem)
        || !_isNonEmptyString(authority.caPem)) {
      _fail(NATIVE_LEAD_LISTENER_CODES.AUTHORITY_UNAVAILABLE);
    }
    // The certificate and key are used here and nowhere else; nothing derived from them is retained in a
    // return value, a log line or a response.
    const server = https.createServer({
      key: authority.serverKeyPem,
      cert: authority.serverCertPem,
      ca: authority.caPem,
      // Trust is never disabled: an untrusted chain, a missing certificate and an expired leaf are all
      // refused by the handshake itself, before any request handler runs.
      requestCert: true,
      rejectUnauthorized: true,
    });
    _authorityFingerprint = typeof authority.authorityFingerprint === 'string' ? authority.authorityFingerprint : '';
    server.on('connection', _track);
    server.on('secureConnection', (socket) => {
      // A resumed TLS session can hand back a cached peer certificate: keep the socket owned either way.
      _track(socket);
    });
    server.on('tlsClientError', (_err, socket) => {
      try { socket.destroy(); } catch { /* expected: the failed handshake socket is already unusable. */ }
    });
    // This lane's requests are counted by the SAME counter as the plaintext lane when the host
    // supplies one; a caller that wires none counts none.
    if (streamAccounting) streamAccounting.track(server);
    server.on('request', (req, res) => {
      _handleRequest(req, res).catch(() => {
        if (!res.headersSent && !res.writableEnded) _deny(res, 500, 'native_lead_request_failed');
      });
    });
    // No permanent 'error' listener: the bind below owns the one-shot rejection, and a later runtime
    // error is observable through the sockets it closes.

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        // One diagnostic, the errno and the port — never a path, a PEM or a caller value. The
        // proxy child already reports this transport's failures on stderr (`[oauth-proxy] native lead
        // listener unavailable: ...`), so the OS cause goes to the same stream.
        console.error(
          `[native-lead-listener] bind failed code=${NATIVE_LEAD_LISTENER_CODES.PORT_UNAVAILABLE}`
          + ` syscall=${(err && err.code) || 'unknown'} port=${LOOPBACK_ADDRESS}:${nativePort}`,
        );
        // A collision is reported, never retried on another port. The OS error travels with it so
        // the refusal names the errno (EADDRINUSE, EACCES, ...) instead of only the bounded code.
        reject(new NativeLeadListenerError(NATIVE_LEAD_LISTENER_CODES.PORT_UNAVAILABLE, { cause: err, port: nativePort }));
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        // Step 4: a handoff successor binds the TLS LISTENING SOCKET its predecessor passed
        // over IPC, so the port never has a gap and no second bind can race an EADDRINUSE. Without a
        // handle this is today's lazy port bind, byte for byte.
        if (inheritedHandle) server.listen(inheritedHandle);
        else server.listen(nativePort, LOOPBACK_ADDRESS);
      } catch (err) {
        // A synchronous `listen()` throw (an unusable handle) is the same failure and is reported the
        // same way, with its own caught error.
        onError(err);
      }
    });
    // The bind outcome has been reported; from here the server must never be able to take the proxy child
    // down with an unhandled 'error' event, so a benign permanent listener absorbs any later runtime event.
    // Nothing is logged and no value is retained: a socket-level event has no caller-facing state to fail.
    server.on('error', () => { /* REPORT: absorbed after the one-shot bind outcome was already reported. */ });
    // Re-check after the bind await: a close that completed during the bind destroys the server it owns
    // rather than publishing it.
    if (_closed || _admissionClosed) {
      await new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });
      _fail(NATIVE_LEAD_LISTENER_CODES.CLOSED);
    }
    _server = server;
  }

  /**
   * Single-flight, lazy, and required before the first `mtls-v1` acknowledgment. Legacy traffic never
   * calls it, so legacy traffic never loads the CA and never starts a TLS listener.
   * @returns {Promise<{port:number}>}
   */
  function ensureReady() {
    if (_closed || _admissionClosed) return Promise.reject(_closedError());
    if (_readyPromise) return _readyPromise;
    // Failure is STICKY: this transport has exactly one port and no retry policy, so a bind collision or
    // a missing authority is a reported state, not something to attempt repeatedly behind the caller.
    _readyPromise = _start().then(() => ({ port: nativePort }), (err) => {
      // A close raced a failed start: report the close, which is what the caller actually asked for, and
      // with no OS cause — the bind is no longer what failed the caller.
      if (_closed || _admissionClosed) throw new NativeLeadListenerError(NATIVE_LEAD_LISTENER_CODES.CLOSED);
      // `_start()` already reported a bounded NativeLeadListenerError (a bind failure carries its
      // errno and port); re-throw THAT error so this single-flight wrapper does not strip the cause. Any
      // other rejection is the authority failure it has always been.
      if (err instanceof NativeLeadListenerError) throw err;
      throw new NativeLeadListenerError(NATIVE_LEAD_LISTENER_CODES.AUTHORITY_UNAVAILABLE);
    });
    return _readyPromise;
  }

  /**
   * Refuse any further initialization. Called as part of close(), and separately by the HTTP-server
   * wrapper so a shutdown in progress cannot admit a new native registration.
   */
  function closeHttpAdmission() {
    _admissionClosed = true;
  }

  /**
   * Step 6: stop ACCEPTING on this listener without touching a single accepted connection.
   * This is the handoff's half of the stop-accepting/stop-serving split: the predecessor is on its
   * way out, so it must not take another connection, and every mTLS request already in flight finishes
   * on the socket it arrived on. Idempotent, and a listener that never became ready resolves at once.
   *
   * The listening handle is released SYNCHRONOUSLY by `close()`; close()'s own callback fires only once
   * every open connection has ended, which is exactly what this function must not wait for.
   * @returns {Promise<void>}
   */
  function stopAccepting() {
    _admissionClosed = true;
    const server = _server;
    if (!server) return Promise.resolve();
    try {
      server.close();
    } catch (err) {
      // expected: a server that is already closed owns nothing to release; the refusal flag above stands.
      void err;
    }
    return Promise.resolve();
  }

  async function _joinInit() {
    if (!_readyPromise) return;
    try {
      await _readyPromise;
    } catch {
      // expected: a failed initialization owns no listener; there is nothing to join.
    }
  }

  async function _closeOnce() {
    // Join a pending initialization so a listener cannot appear after this close resolved, then release
    // exactly the sockets this controller accepted and the one server it created.
    await _joinInit();
    for (const socket of [..._sockets]) {
      try { socket.destroy(); } catch { /* expected: a socket that is already gone needs no further release. */ }
    }
    _sockets.clear();
    const server = _server;
    _server = null;
    if (server) {
      await new Promise((resolve) => {
        try { server.close(() => resolve()); } catch { resolve(); }
      });
    }
  }

  /**
   * Close the controller. The closed flag is set BEFORE the first await, so any startup completion that
   * races this close observes a closed controller and publishes nothing.
   * @param {Function} [callback] optional Node-style completion callback
   * @returns {Promise<void>}
   */
  function close(callback) {
    _closed = true;
    _admissionClosed = true;
    if (!_closePromise) _closePromise = _closeOnce();
    if (typeof callback === 'function') {
      _closePromise.then(() => callback(), () => callback());
    }
    return _closePromise;
  }

  return {
    ensureReady,
    close,
    closeHttpAdmission,
    stopAccepting,
    /** Step 4: the LIVE server, for `child.send(msg, listener.server())`. Null until ready. */
    server: () => _server,
    nativePort,
    baseUrl: `https://${LOOPBACK_ADDRESS}:${nativePort}/native-lead/v1`,
    isReady: () => _server !== null,
    socketCount: () => _sockets.size,
    authorityFingerprint: () => _authorityFingerprint,
  };
}

// The un-wrapped close is remembered ON the server (never in a module global: two servers can be alive
// in one process) so a LATER wrap can replace the behaviour instead of stacking on top of it. The
// handoff drain (step 6) installs its wrap after start() already installed the normal-mode one,
// and a stacked wrap would run the destroying close underneath the non-destroying stop.
const kOriginalServerClose = Symbol('ctmHttpServerOriginalClose');

/**
 * Wrap an HTTP server's `close` so the native listener starts closing IMMEDIATELY and the caller's
 * callback fires only once BOTH joins completed.
 *
 * Why the wrap exists: Node's `server.close(cb)` waits for every open connection. A native admin
 * registration is one of those connections, and it is the very request that starts the TLS listener —
 * so a shutdown that waited on the HTTP server's own 'close' event before touching the listener could
 * wait on a request whose completion depends on the listener it has not closed yet. Closing the
 * controller first removes that ordering hazard; the callback still waits for both, and `close()`
 * returns the server, exactly as Node's does.
 *
 * `drain:false` (every existing caller, and every caller that passes no options) is today's
 * behaviour byte for byte: admission closed, sockets destroyed. `drain:true` is the handoff's
 * stop-ACCEPTING half — the listener releases its listening socket and every accepted connection keeps
 * serving; the predecessor exits once the counter reaches zero, or at the drain deadline (step 7).
 *
 * @param {import('http').Server} server
 * @param {{close:Function, closeHttpAdmission:Function, stopAccepting?:Function}} listener
 * @param {{drain?:boolean}} [options]
 * @returns {import('http').Server} the same server
 */
function wrapHttpServerClose(server, listener, { drain = false } = {}) {
  const originalClose = server[kOriginalServerClose] || server.close;
  server[kOriginalServerClose] = originalClose;
  server.close = function close(callback) {
    let nativeDone;
    if (drain && typeof listener.stopAccepting === 'function') {
      nativeDone = listener.stopAccepting();
    } else {
      listener.closeHttpAdmission();
      nativeDone = listener.close();
    }
    const httpDone = new Promise((resolve) => {
      try {
        originalClose.call(this, () => resolve());
      } catch {
        resolve();
      }
    });
    Promise.all([nativeDone, httpDone]).then(
      () => { if (typeof callback === 'function') callback(); },
      () => { if (typeof callback === 'function') callback(); },
    );
    return this;
  };
  return server;
}

module.exports = {
  NATIVE_LEAD_LISTENER_CODES,
  PROVIDER_THREAD_HEADER,
  NativeLeadListenerError,
  createNativeLeadListener,
  wrapHttpServerClose,
};
