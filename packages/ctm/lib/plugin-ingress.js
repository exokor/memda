'use strict';

// Plugin ingress: the generic Unix-socket listener machinery core shares with every plugin
// that registers an ingress listener through `api.ingress.registerListener`.
//
// A Unix socket is a FILESYSTEM object, so this module owns exactly that policy — the socket
// must live in a 0700 directory, be 0600, and a stale or foreign file at that path must never
// be adopted — plus the process-wide mark that makes every request accepted on a plugin
// listener remote BY CONSTRUCTION (never loopback, always the scheme and trusted host its
// declared trust policy names). Nothing here knows which plugin registered a listener: the
// registry lives in packages/shared/plugin-host and is read through its query functions.

const fs = require('fs');
const path = require('path');
const { getDataDir } = require('./data-dir');
const { noteBytes } = require('./peer-traffic-accounting');
const { featureForIngressRoute } = require('./relay-budget-registry');
const { getRelayBudget } = require('./relay-budget');
const pluginHost = require('@memda/shared/plugin-host');

// The process-wide ingress mark. Deliberately a GLOBAL symbol rather than a module export:
// `packages/shared/request-provenance.js` (and its byte-identical standalone copy in packages/agent/) must
// answer "did this request arrive on a plugin ingress socket?" without requiring a
// CTM file, so both sides agree on the key through the symbol registry. The
// listener writes `socket[INGRESS_PLUGIN] = { pluginId, listenerId }` in
// attachIngressListener() below; the readers are lib/transport-security.js ingressPolicy()
// and the first lines of isLoopbackRequest() in packages/shared/request-provenance.js.
const INGRESS_PLUGIN = Symbol.for('ctm.ingress.plugin');

// macOS sun_path is 104 bytes INCLUDING the NUL terminator, so a path of 104 bytes or more
// cannot be bound. A caller refuses to open the listener past this.
const INGRESS_SOCKET_PATH_MAX_BYTES = 103;

// per-plugin-listener admission state and the sockets that arrived on it.
// Both are process-local and keyed by `<pluginId>:<listenerId>`, so disabling one plugin's
// listener can never touch another plugin's sockets — the disposition step walks the mark that
// was written on the socket at accept time, and nothing else.
const _admission = new Map(); // `${pluginId}:${listenerId}` -> false when closed (absent = open)
const _sockets = new Map(); // `${pluginId}:${listenerId}` -> Set<socket> accepted and not yet closed

function _listenerKey(pluginId, listenerId) {
  return `${String(pluginId)}:${String(listenerId)}`;
}

function _unknownListener(pluginId, listenerId) {
  const error = new Error(`unknown or foreign ingress listener "${String(listenerId)}" for plugin "${String(pluginId)}"`);
  error.code = 'plugin_listener_unknown';
  return error;
}

/** True while new connections on this listener are admitted (the default, and after enable). */
function isIngressAdmissionOpen(pluginId, listenerId) {
  return _admission.get(_listenerKey(pluginId, listenerId)) !== false;
}

/**
 * Turn one registered plugin listener's admission on (`enabled === true`) or off.
 * Disabling closes admission FIRST, then destroys the sockets bearing this plugin/listener mark,
 * and reports how many it closed. The listener id is resolved inside the plugin's own key space,
 * so a foreign or unregistered id is refused with `plugin_listener_unknown` — a plugin can only
 * ever control a listener it registered itself (never widen another listener's trust).
 *
 * @returns {Promise<{enabled: boolean, closedConnections: number}>}
 */
function setIngressEnabled(pluginId, listenerId, enabled, { logger = console } = {}) {
  const key = _listenerKey(pluginId, listenerId);
  if (!pluginHost.getIngressListener(pluginId, listenerId)) {
    return Promise.reject(_unknownListener(pluginId, listenerId));
  }
  if (enabled === true) {
    _admission.set(key, true);
    return Promise.resolve({ enabled: true, closedConnections: 0 });
  }
  _admission.set(key, false); // 1. admission closed: no new socket is ever marked
  const set = _sockets.get(key);
  let closedConnections = 0;
  if (set) {
    for (const socket of [...set]) {
      if (!_isOwnMarkedSocket(socket, pluginId, listenerId)) continue;
      try {
        socket.destroy(); // 2. only sockets bearing THIS plugin/listener mark
        closedConnections += 1;
      } catch (error) {
        logger.warn(`[plugin-ingress] socket destroy failed for ${key}: ${error.message}`);
      }
    }
    set.clear();
  }
  return Promise.resolve({ enabled: false, closedConnections });
}

function _isOwnMarkedSocket(socket, pluginId, listenerId) {
  const mark = socket && socket[INGRESS_PLUGIN];
  return !!mark && mark.pluginId === String(pluginId) && mark.listenerId === String(listenerId);
}

// Accepted ingress sockets, keyed weakly so nothing is retained past the socket's life.
const _ingressSocketSpans = new WeakMap();

/**
 * The keyid a signed peer PRESENTED, read off `Signature-Input` (the
 * lib/api/hub-bridge-peer.js `_presentedKeyId` reader), or '' when it cannot be read. This is the id
 * the caller CLAIMS; it is only used to LABEL traffic, never to authenticate it (the auth wall still
 * verifies the whole header).
 */
function _presentedPeerId(req) {
  const headers = (req && req.headers) || {};
  const raw = headers['signature-input'] || headers['Signature-Input'];
  const match = /;\s*keyid="([^"]*)"/.exec(String(raw || ''));
  return match ? String(match[1]).trim() : '';
}

// The peer a request CLAIMS to be, off the `x-ctm-sync-peer` header — the header
// `lib/peer-transport.js` (its `SYNC_PEER_HEADER`) sends with an outbound peer request. It is the
// FALLBACK label for a caller that presented no signature keyid, and like the keyid it is only ever
// used to LABEL traffic: the label says so (`claimed:<value>`), and the auth wall still decides
// whether the request runs. The READ lives in the auth wall (`lib/auth-context.js
// claimedPeerIdFromRequest`, the ONE module bin/header-identity-lint.js allows to read the header) and
// is INJECTED here — the `configureIngressRequestClassify` idiom just below — rather than required:
// lib/auth-context.js is not in packages/ctm/db.js's forward closure, so a require edge would grow it
// (tools/test-reach-lint.js). server/init/03.js installs it at boot; unset, nothing is claimed.
let _claimedPeerIdReader = null;

/** Boot seam: install the CLAIMED-label reader, or `null` to claim nothing. */
function configureIngressClaimedPeerReader(reader) {
  _claimedPeerIdReader = typeof reader === 'function' ? reader : null;
}

/**
 * The CLAIMED label (`claimed:<value>`) the injected reader derived for this request, or '' when no
 * reader is installed or the caller claimed nothing. Always a string; never throws.
 */
function _claimedPeerId(req) {
  if (!_claimedPeerIdReader) return '';
  try {
    return String(_claimedPeerIdReader(req) || '');
  } catch {
    // expected: a claim is best-effort traffic LABELLING; a reader fault must never break the ingress
    // request path, and an unreadable claim is exactly `relay:anonymous`
    return '';
  }
}

// The request-class reader the ingress byte ledger labels each socket with, installed at
// boot by server/init/03.js from lib/transport-security.js's `classifyTunnelRequest`. It is a
// caller-injected seam (the lib/machine-owner-label.js `configure()` idiom), NOT a require:
// lib/transport-security.js itself requires THIS module (its `ingressPolicy()` reads the
// INGRESS_PLUGIN mark), so a require back would close a lib/** cycle.
let _classifyIngressRequest = null;

/** Boot seam: install the request-class reader, or `null` to fall back to the `local` default. */
function configureIngressRequestClassify(classifier) {
  _classifyIngressRequest = typeof classifier === 'function' ? classifier : null;
}

// The route -> feature table for RELAY INGRESS now lives in
// `lib/relay-budget-registry.js` — pure data plus the `featureForIngressRoute` lookup — because the
// SENDER guard (lib/peer-relay-count.js -> lib/relay-budget.js) must ask the very same table. The table was kept
// inline here to avoid a new file in `packages/ctm/db.js`'s forward closure; a later change moved
// that (the module is required by both sides, and the reach ratchet delta is reported, not baselined).
// The rows are FROZEN and data-driven, so the enforcement and the label can never disagree.

/**
 * Label the FIRST request/upgrade on an ingress socket with the FEATURE that
 * owns its route — `featureForIngressRoute`: `ingress:box-replica`, `ingress:memory-sync`,
 * `ingress:viewer-ws` for an upgrade, else `ingress:<feature>` — and the peer it signed as
 * (`relay:anonymous` when unsigned). The feature table is asked with the upgrade flag, because a
 * WebSocket upgrade is recognisable by the EVENT, not the path. Later requests on the same keep-alive
 * socket change nothing, so the cost is O(1) per socket.
 */
function _noteIngressRequest(socket, req, isUpgrade) {
  const span = socket && _ingressSocketSpans.get(socket);
  if (!span || span.stream) return;
  const pathname = req && typeof req.url === 'string' ? req.url : '';
  const route = featureForIngressRoute(req && req.method, pathname, isUpgrade === true);
  span.feature = route.feature;
  span.stream = `ingress:${route.feature}`;
  // The route CLASS the transport computes stays beside the feature: the FEATURE owns the route, the
  // CLASS says how the request travelled. Keeping the reader here is also why the boot seam
  // (`configureIngressRequestClassify`, installed by server/init/03.js) keeps its one consumer.
  span.class = _ingressRouteClass(req);
  span.peerId = _presentedPeerId(req) || _claimedPeerId(req) || 'relay:anonymous';
}

/**
 * The RECEIVER side of the relay byte budget. Every byte on an ingress socket arrived over
 * the relay, so a request is admitted — or refused — BEFORE it is handed to the server's own handler.
 * A refusal is answered `403 application/json`
 * `{"error":"relay_policy_refused","feature":<f>,"reason":<r>}` written from the request HEADERS alone:
 * the body is never read (the client's stream is left untouched) and the connection is ended cleanly.
 * A WebSocket upgrade is never refused here — the upgrade path stays `allow`.
 *
 * @returns {boolean} true when the request was refused, so the caller must NOT hand it on
 */
function _refuseRelayIngress(req, res, logger) {
  let verdict;
  try {
    verdict = getRelayBudget().admit({
      side: 'ingress',
      method: req && req.method,
      pathname: req && req.url,
      isUpgrade: false,
      peerId: _presentedPeerId(req) || _claimedPeerId(req),
    });
  } catch {
    // expected: a budget fault must never break the ingress path — the byte ledger still counts, and a
    // refusal is only ever produced by a verdict the budget actually reached
    return false;
  }
  if (!verdict || verdict.ok !== false) return false;
  try {
    const payload = JSON.stringify({ error: 'relay_policy_refused', feature: verdict.feature, reason: verdict.reason });
    if (res && typeof res.writeHead === 'function') {
      res.writeHead(403, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    } else if (res && typeof res.end === 'function') {
      res.end(payload);
    }
  } catch (error) {
    logger.warn(`[plugin-ingress] relay refusal write failed: ${error.message}`);
  }
  return true;
}

/** The request-class half of a span — `classifyTunnelRequest().kind`, or `local` by default. */
function _ingressRouteClass(req) {
  try {
    const classified = _classifyIngressRequest ? _classifyIngressRequest(req) : null;
    if (classified && typeof classified.kind === 'string' && classified.kind) return classified.kind;
  } catch {
    // expected: an unclassifiable request still gets a span, under the default class
  }
  return 'local';
}

/** Record one accepted ingress socket's bytes at close (O(1); never blocks or throws). */
function _trackIngressSocket(socket) {
  if (!socket || typeof socket.once !== 'function') return;
  _ingressSocketSpans.set(socket, { stream: null, peerId: null });
  socket.once('close', () => {
    const span = _ingressSocketSpans.get(socket) || {};
    _ingressSocketSpans.delete(socket);
    const read = Number(socket.bytesRead);
    const written = Number(socket.bytesWritten);
    // Ingress IS the relay (the socket exists only because a peer reached this box over the
    // tunnel), so every byte here travelled `via:'relay'`.
    try {
      noteBytes({ peerId: span.peerId || 'relay:anonymous', stream: span.stream || 'ingress:local', direction: 'in', bytes: Number.isFinite(read) ? read : 0, via: 'relay' });
      noteBytes({ peerId: span.peerId || 'relay:anonymous', stream: span.stream || 'ingress:local', direction: 'out', bytes: Number.isFinite(written) ? written : 0, via: 'relay' });
    } catch {
      /* expected: accounting is diagnostics and must never affect the socket's release */
    }
  });
}

/** Test seam: forget every admission flag and every tracked socket. */
function resetIngressAdmissionForTests() {
  _admission.clear();
  _sockets.clear();
}

/** The `api.ingress.setEnabled` adapter core installs (setHostAdapters({ ingress: ... })). */
const ingressControlAdapter = Object.freeze({ setEnabled: setIngressEnabled });

function _defaultUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

/**
 * Prepare `<dir>/ingress.sock`'s directory and clear a stale socket. Returns
 * `{ ok: false, code, message }` — never throws — when the path must not be used;
 * the caller then skips the listener entirely (the primary listener still starts).
 */
function prepareIngressSocketPath(sockPath, {
  fsImpl = fs,
  uid = _defaultUid(),
  logger = console,
} = {}) {
  const target = String(sockPath || '');
  if (!target) return { ok: false, code: 'ingress_path_empty', message: 'no socket path' };
  const byteLength = Buffer.byteLength(target);
  if (byteLength > INGRESS_SOCKET_PATH_MAX_BYTES) {
    const message = `${target} is ${byteLength} bytes (limit ${INGRESS_SOCKET_PATH_MAX_BYTES}; macOS sun_path holds 104 incl. NUL)`;
    logger.error(`[startup] ingress_path_too_long: ${message} — ingress listener disabled.`);
    return { ok: false, code: 'ingress_path_too_long', message };
  }
  const dir = path.dirname(target);
  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = fsImpl.statSync(dir);
    if (uid !== null && dirStat.uid !== uid) {
      const message = `${dir} is owned by uid ${dirStat.uid}, not ${uid}`;
      logger.error(`[startup] ingress_path_in_use: ${message} — ingress listener disabled.`);
      return { ok: false, code: 'ingress_path_in_use', message };
    }
    // mkdir's mode is masked by umask, so the 0700 is re-asserted explicitly for
    // both the freshly created and the pre-existing (own) directory.
    fsImpl.chmodSync(dir, 0o700);
  } catch (error) {
    const message = `cannot prepare ${dir}: ${error.message}`;
    logger.error(`[startup] ingress_path_in_use: ${message} — ingress listener disabled.`);
    return { ok: false, code: 'ingress_path_in_use', message };
  }
  let existing = null;
  try {
    existing = fsImpl.lstatSync(target);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      const message = `${target}: ${error.message}`;
      logger.error(`[startup] ingress_path_in_use: ${message} — ingress listener disabled.`);
      return { ok: false, code: 'ingress_path_in_use', message };
    }
  }
  if (existing) {
    const isSocket = typeof existing.isSocket === 'function' && existing.isSocket();
    if (!isSocket || (uid !== null && existing.uid !== uid)) {
      const message = `${target} exists and is ${isSocket ? `a socket owned by uid ${existing.uid}, not ${uid}` : 'not a socket'}`;
      logger.error(`[startup] ingress_path_in_use: ${message} — left alone; ingress listener disabled.`);
      return { ok: false, code: 'ingress_path_in_use', message };
    }
    try {
      fsImpl.unlinkSync(target);
    } catch (error) {
      const message = `cannot unlink stale socket ${target}: ${error.message}`;
      logger.error(`[startup] ingress_path_in_use: ${message} — ingress listener disabled.`);
      return { ok: false, code: 'ingress_path_in_use', message };
    }
  }
  return { ok: true, code: null, dir };
}

/** chmod 0600 the just-bound socket. Logs (never throws) on failure. */
function sealIngressSocket(sockPath, { fsImpl = fs, logger = console } = {}) {
  try {
    fsImpl.chmodSync(sockPath, 0o600);
    return { ok: true };
  } catch (error) {
    logger.error(`[startup] ingress_chmod_failed: ${sockPath}: ${error.message}`);
    return { ok: false, code: 'ingress_chmod_failed', message: error.message };
  }
}

/** Unlink the socket on shutdown — only while it is still a socket owned by this uid. */
function removeIngressSocket(sockPath, {
  fsImpl = fs,
  uid = _defaultUid(),
  logger = console,
} = {}) {
  try {
    const st = fsImpl.lstatSync(sockPath);
    if (!(typeof st.isSocket === 'function' && st.isSocket())) return { ok: true, removed: false, reason: 'not_a_socket' };
    if (uid !== null && st.uid !== uid) return { ok: true, removed: false, reason: 'foreign_uid' };
    fsImpl.unlinkSync(sockPath);
    return { ok: true, removed: true };
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, removed: false, reason: 'missing' };
    logger.warn(`[shutdown] ingress_unlink_failed: ${sockPath}: ${error.message}`);
    return { ok: false, removed: false, reason: error.code || 'error' };
  }
}

/**
 * Every registered ingress listener's prepared socket path. A
 * listener whose socketPath(ctx) is '' (disabled), resolves outside ctx.dataDir, or fails the
 * fsPolicy preparation (0700 own dir, stale own socket only) is skipped — with nothing
 * registered the result is [] and core binds no ingress listener at all.
 *
 * @returns {Array<{pluginId: string, listenerId: string, path: string}>}
 */
function ingressListenerPaths({ dataDir = getDataDir(), logger = console } = {}) {
  const root = path.resolve(String(dataDir || ''));
  const out = [];
  for (const listener of pluginHost.listIngressListeners()) {
    let sockPath = '';
    try {
      sockPath = String(listener.socketPath({ dataDir: root }) || '');
    } catch (error) {
      logger.error(`[startup] ingress_socket_path_failed: ${listener.pluginId}:${listener.id}: ${error.message} — listener disabled.`);
      continue;
    }
    if (!sockPath) continue;
    const resolved = path.resolve(sockPath);
    const rel = path.relative(root, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      logger.error(`[startup] ingress_socket_outside_data_dir: ${listener.pluginId}:${listener.id}: ${resolved} — listener disabled.`);
      continue;
    }
    if (prepareIngressSocketPath(resolved, { logger }).ok) out.push({ pluginId: listener.pluginId, listenerId: listener.id, path: resolved });
  }
  return out;
}

/**
 * Wire one ingress listener ({ server, path }) for the registered listener
 * `<pluginId>:<listenerId>`: mark every accepted socket (the property, not a header, that
 * makes a request remote everywhere), seal the bound socket at 0600, run the listener's
 * onAttach hook, and on close stop that hook and unlink the socket if it is still ours. Any
 * further option is passed through to the hook (an operator, or a test, can inject a plugin's
 * own paths/clock there).
 */
function attachIngressListener(listener, { pluginId, listenerId, dataDir = getDataDir(), logger = console, ...hookOpts } = {}) {
  const entry = pluginHost.getIngressListener(pluginId, listenerId);
  const mark = Object.freeze({ pluginId: String(pluginId), listenerId: String(listenerId) });
  const key = _listenerKey(pluginId, listenerId);
  const hook = entry && entry.onAttach ? entry.onAttach({ ...hookOpts, dataDir, logger }) : null;
  listener.server.on('connection', (socket) => {
    // A disabled listener admits nothing — the socket is refused before it is marked,
    // so `isLoopbackRequest()`-style readers never see a remote request that policy turned off.
    if (!isIngressAdmissionOpen(pluginId, listenerId)) {
      try {
        socket.destroy();
      } catch (error) {
        logger.warn(`[plugin-ingress] admission-refused destroy failed for ${key}: ${error.message}`);
      }
      return;
    }
    socket[INGRESS_PLUGIN] = mark;
    let accepted = _sockets.get(key);
    if (!accepted) {
      accepted = new Set();
      _sockets.set(key, accepted);
    }
    accepted.add(socket);
    if (typeof socket.once === 'function') socket.once('close', () => accepted.delete(socket));
    _trackIngressSocket(socket); // Bytes noted at close, labelled by the first request
  });
  // The labelling pass, plus the RECEIVER guard. The server's own `request`
  // listeners (core's `_ledgeredHttpHandler`, registered when the server was created) run BEFORE
  // anything attached here, so the guard is installed at the FRONT: the listeners present now are
  // re-run behind it, and a refused relay route never reaches them — it is answered 403 from the
  // headers alone and its body is never read. `upgrade` stays a passive labelling pass.
  const priorRequestListeners = listener.server.listeners('request');
  listener.server.removeAllListeners('request');
  listener.server.on('request', (req, res) => {
    _noteIngressRequest(req && req.socket, req, false);
    if (_refuseRelayIngress(req, res, logger)) return;
    for (const fn of priorRequestListeners) fn.call(listener.server, req, res);
  });
  listener.server.on('upgrade', (req, socket) => _noteIngressRequest(socket, req, true));
  listener.server.on('listening', () => { sealIngressSocket(listener.path, { logger }); });
  listener.server.on('close', () => {
    if (hook && typeof hook.stop === 'function') hook.stop();
    removeIngressSocket(listener.path, { logger });
    _sockets.delete(key);
  });
  return hook;
}

module.exports = {
  INGRESS_PLUGIN,
  INGRESS_SOCKET_PATH_MAX_BYTES,
  attachIngressListener,
  configureIngressClaimedPeerReader,
  configureIngressRequestClassify,
  featureForIngressRoute,
  ingressControlAdapter,
  ingressListenerPaths,
  isIngressAdmissionOpen,
  prepareIngressSocketPath,
  removeIngressSocket,
  resetIngressAdmissionForTests,
  sealIngressSocket,
  setIngressEnabled,
  _claimedPeerId,
  _presentedPeerId,
};
