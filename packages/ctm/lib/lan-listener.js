'use strict';

// The LAN listener — the strict-HTTPS server a POOLED machine runs on its own private IPv4
// addresses — and the machines-only rule that gates it.
//
// What this module is: one cohesive controller for a set of standalone `https` servers, plus the
// two pure predicates the request gate needs. It is STANDALONE ON PURPOSE (the
// lib/model-proxy/native-lead-listener.js precedent, never a `buildCtmListenerConfigs` entry):
// lib/server-listeners.js has ~15 lines of baseline headroom, and a config entry would also drag the
// new listener into the boot watchdog, the ingress-mark plumbing and `boundListenerUrls()` — none of
// which this slice may touch.
//
// What it is NOT: it mints no identity and decides no policy beyond "this address set, this port,
// these flags", it never widens lib/transport-security.js's bind-host validator, it never puts a
// PEM, a key or a caller value into a return DTO, and a bind failure on one address is a skipped
// address with one log line — never a boot failure.
//
// The ingress mark (`Symbol.for('ctm.ingress.lan')`) is this module's one piece of process-wide
// state: every socket these servers accept carries it, and packages/shared/request-provenance.js + the
// request gate read it back through the global symbol registry (the reach/plugin precedent), so
// nothing downstream has to require this file to see the mark.
//
// Address policy: every non-internal IPv4 in 10/8, 172.16/12 or 192.168/16. Link
// local (169.254/16) and CGNAT (100.64/10) are NOT private LAN, so they are excluded by
// `isPrivateLanIPv4` itself rather than by a second exclusion list.
//
// Adds the second
// half of that policy: an address is advertised only when its INTERFACE is hardware-backed, as
// reported by the OS's own registry (Linux sysfs, macOS NetworkInterfaces.plist) — never by an
// interface-name list. packages/shared/platform/net-interfaces.js owns that classification; this module consumes
// it. An unreadable registry is UNKNOWN, which keeps every address and warns once per process, so a
// platform without a rule can never silently stop advertising this machine.
//
// That classifier lives in lib/lan-shared.js, NOT here: the dial path (lib/peer-transport.js) needs
// the same predicate, and taking it from this file dragged this HTTPS listener and its TLS chain
// into the dialer's closure. This module still EXPORTS it (re-exported below), so
// `require('./lan-listener').isPrivateLanIPv4` keeps working for existing callers and tests.
//
// Limit: exactly ONE live set per process (a boot path, not a pool). A second start replaces the
// module-level snapshot; call `stop()` on the handle you hold.

const https = require('node:https');
const os = require('node:os');

const { ensureLanTlsMaterial } = require('./lan-tls');
// The relay-peer source names come from the one set (tests/remote-status-peer-auth.test.js).
// MACHINE_PRINCIPAL_SOURCES (the machine-principal class) is defined beside these two.
const { MACHINE_PRINCIPAL_SOURCES } = require('./relay-peer-sources');
const { LAN_PORT_OFFSET, lanDirectEnabled, lanPortOverride } = require('./lan-direct-flag');
// The OS's own hardware-port registry (kept out of this file for size and because it is
// pure policy — no listener, no TLS chain).
const { loadInterfaceRegistry } = require('@memda/shared/platform/net-interfaces');
// The one LAN-address classifier, shared with the dial path (lib/peer-transport.js) — see the
// address-policy note above.
const { isPrivateLanIPv4 } = require('./lan-shared');

// The reach/plugin idiom: one global-registry symbol, readable by any module without a require.
const LAN_INGRESS = Symbol.for('ctm.ingress.lan');
// The finite refusal code. It names the RULE, never the credential or the path that tripped it.
const LAN_MACHINES_ONLY_CODE = 'lan_listener_machines_only';

// The only principal classes the LAN listener serves: a pool bearer (`machine-pool`,
// verified synchronously against the loaded pool state), an env peer bearer (`sync-peer-token`) and
// `pool-uplink` (the same pool credential resolved over this machine's own uplink). Each is proof of
// a MACHINE, never of a human: defined once in lib/relay-peer-sources.js beside the other
// two machine-principal sets, imported here — this file no longer owns a fourth spelling of it.

// Static, bounded codes (no path, no errno text, no caller value in any message).
const LAN_LISTENER_CODES = Object.freeze({
  INPUT_INVALID: 'lan_listener_input_invalid',
  TLS_UNAVAILABLE: 'lan_listener_tls_unavailable',
});

class LanListenerError extends Error {
  constructor(code, message) {
    super(message || `lan listener operation failed: ${code}`);
    this.name = 'LanListenerError';
    this.code = code;
  }
}

function _fail(code) {
  throw new LanListenerError(code, `lan listener operation failed: ${code}`);
}

// --- address policy ---------------------------------------------------------------------------

/**
 * Every private LAN IPv4 this host currently has, one row per address, de-duplicated (an address
 * listed on two interfaces is served once).
 *
 * With a `registry`, an address whose interface the OS's registry calls VIRTUAL
 * (`hardwareBacked(name) === false` — docker0, veth, tun, wireguard, a VM bridge) is dropped, and
 * the kept rows are ordered with the interface carrying the IPv4 default route first, then by the
 * registry's interface rank, then by address last so the list is deterministic. `true` and `null`
 * (unknown) are both kept — an unreadable registry fails open and is warned about once per process
 * by the registry module itself. Each kept row then carries `hardware: true|null`.
 *
 * With `registry` null (the default) this is EXACTLY the earlier function: every non-internal
 * private IPv4, sorted by address, and no `hardware` key on the rows.
 *
 * @param {object} [networkInterfaces] the `os.networkInterfaces()`-shaped map (injected in tests)
 * @param {{registry?: {hardwareBacked:Function, rank:Function}|null}} [options]
 * @returns {Array<{interface:string, address:string, netmask:string, hardware?:true|null}>}
 */
function listLanAddresses(networkInterfaces, { registry = null } = {}) {
  const table = networkInterfaces && typeof networkInterfaces === 'object'
    ? networkInterfaces
    : (typeof networkInterfaces === 'function' ? networkInterfaces() : os.networkInterfaces());
  const byAddress = new Map();
  for (const [name, entries] of Object.entries(table || {})) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || entry.internal === true) continue;
      const family = entry.family === 4 ? 'IPv4' : String(entry.family || '');
      if (family !== 'IPv4') continue;
      const address = String(entry.address || '').trim();
      if (!isPrivateLanIPv4(address) || byAddress.has(address)) continue;
      const ifname = String(name || '');
      const row = { interface: ifname, address, netmask: String(entry.netmask || '') };
      if (registry) {
        const hardware = registry.hardwareBacked(ifname);
        // A registry FACT of "virtual" is the only answer that removes an address; unknown keeps it.
        if (hardware === false) continue;
        row.hardware = hardware === true ? true : null;
      }
      byAddress.set(address, row);
    }
  }
  const rows = [...byAddress.values()];
  if (!registry) return rows.sort((a, b) => a.address.localeCompare(b.address));
  const rankOf = (ifname) => {
    try {
      const rank = registry.rank(ifname);
      return Number.isFinite(rank) ? rank : 0;
    } catch {
      return 0; // expected: a rank lookup that throws ranks nothing above another, so the address tiebreak decides.
    }
  };
  return rows.sort((a, b) => rankOf(a.interface) - rankOf(b.interface) || a.address.localeCompare(b.address));
}

/**
 * The interface names this host enumerated, for the one warn line `startLanListeners` writes when the
 * address list comes back empty — names only, never an address, and bounded so a host with a
 * pathological interface table cannot print an unbounded line.
 *
 * @param {object|Function} [networkInterfaces] the same seam `listLanAddresses` takes
 * @returns {string} `en0+eth0`, `none`, or `unreadable`
 */
function _interfaceNames(networkInterfaces) {
  try {
    const table = networkInterfaces && typeof networkInterfaces === 'object'
      ? networkInterfaces
      : (typeof networkInterfaces === 'function' ? networkInterfaces() : os.networkInterfaces());
    const names = Object.keys(table || {});
    return names.length ? names.join('+').slice(0, 200) : 'none';
  } catch {
    return 'unreadable'; // expected: an enumeration that throws is reported as such, never as "no interface exists"
  }
}

/**
 * The port the LAN listener binds: an explicit `port` wins (0 = the OS assigns one — the
 * fixture seam), else `CTM_LAN_PORT`, else the primary port + LAN_PORT_OFFSET.
 *
 * @param {{port?:number, override?:number, primaryPort?:number}} input
 * @returns {number}
 */
function resolveLanPort({ port, override, primaryPort } = {}) {
  if (Number.isInteger(port) && port >= 0) return port;
  if (Number.isInteger(override) && override > 0) return override;
  const base = Number.isInteger(primaryPort) && primaryPort > 0 ? primaryPort : 0;
  return base + LAN_PORT_OFFSET;
}

// --- the machines-only rule -----------------------------------------------------------

/** True for a socket accepted by a LAN listener (read through the global symbol registry). */
function isLanIngressSocket(socket) {
  return !!(socket && socket[LAN_INGRESS]);
}

/** True only for a resolved MACHINE principal — never a cookie, device token, env token or loopback. */
function isMachinePrincipal(auth) {
  if (!auth || auth.authenticated !== true) return false;
  return MACHINE_PRINCIPAL_SOURCES.has(String(auth.source || ''));
}

/**
 * The LAN listener's one authorization rule: a request on a LAN-marked socket is
 * served only when its resolved principal is a machine. Everything else — an owner cookie session, a
 * device token, a phone ticket, an env-scoped token, a loopback claim, a credential-less request and
 * a rule-less path alike — is refused here, so the caller MUST run this before any owner-session
 * branch or unruled-loopback shortcut.
 *
 * Pure: it resolves nothing and reads no global. The caller resolves the principal with the legacy
 * resolver (`resolveAuthContext`, skipping the owner-session runtime) and hands it in — a LAN
 * request is never resolved as the owner.
 *
 * @param {{socket?:object}} req
 * @param {object|null} auth the resolved principal for this request
 * @returns {null|{status:number, code:string}} null when the request may continue
 */
function lanMachinesOnlyRefusal(req, auth) {
  if (!isLanIngressSocket(req && req.socket)) return null;
  if (isMachinePrincipal(auth)) return null;
  return { status: 403, code: LAN_MACHINES_ONLY_CODE };
}

// --- the deny-by-default first-contact allowlist ----------------------------

// The EXACT `${METHOD} ${pathname}` set a LAN socket with no credential may reach. These are the
// three first-contact calls of the pairing handshake. FROZEN and enumerable on purpose (the Syncthing `/rest/noauth/` precedent): the
// LAN gate in server/parts/11-authorize-ws.js admits a request with no principal ONLY when its
// `${method} ${pathname}` is exactly one of these, and everything else on a LAN socket is refused
// `lan_listener_machines_only` before liveness, ingest, api-cloudflare, mobile-auth and static dispatch.
//
// `POST /api/machine-pairing/lan-key-proof` stays on the list: its dialer carries no credential
// by construction (lib/peer-transport.js `fetchLanKeyProof`) and it answers only a signature over
// public values, and the stable-identity self-repin sweep depends on it. It is not new surface.
const LAN_FIRST_CONTACT_ROUTES = Object.freeze([
  'GET /api/machine-pairing/identity',
  'POST /api/machine-pairing/join',
  'POST /api/machine-pairing/lan-key-proof',
]);

/**
 * Exact-match membership in `LAN_FIRST_CONTACT_ROUTES` — no prefix, no case-folding, no trailing-slash
 * tolerance. The method is upper-cased (a client may send any case); the pathname is compared
 * byte-for-byte against the WHATWG-normalised `url.pathname`, so a `%2F` spelling, a trailing slash or
 * a case variant of the path is NOT the allowlisted route.
 *
 * @param {string} method
 * @param {string} pathname
 * @returns {boolean}
 */
function isLanFirstContactRoute(method, pathname) {
  return LAN_FIRST_CONTACT_ROUTES.includes(`${String(method || '').toUpperCase()} ${String(pathname || '')}`);
}

// --- listeners --------------------------------------------------------------------------------

// The live snapshot (rows) and the pending WebSocket upgrade handler. Module-level because
// `currentLanListeners()` is the advertising seam later slices read, and because the upgrade router
// is defined by a LATER init module than the one that starts the listener.
let _rows = [];
let _pendingUpgradeHandler = null;
// Follow-up: the LAST interface registry this module loaded, so a reader that
// already depends on the LAN listener's own bind decision (`lib/api/machine-pool.js` `_interfaceIps`,
// reached through a wildcard-bound listener) can apply the SAME hardware-backed filter and rank
// ordering WITHOUT a second, possibly-disagreeing `os.networkInterfaces()` read. `null` until a
// listener boot has loaded one — "no registry yet", so a wildcard bind keeps today's raw enumeration.
let _interfaceRegistry = null;

// Fd exhaustion is INVISIBLE
// at the TLS accept layer — libuv closes the inbound socket and fires NO server event — so the LAN
// listener is the one place the process can still *report* "the local machine ran out of descriptors"
// before it stops serving. Rather than reach into the watchdog, this module exposes a sink the boot
// wiring points at the shared fd-evidence primitive (`S._fdEvidence.noteError`). Only LOCAL errnos
// (EMFILE/ENFILE/ENOBUFS/ENOMEM — never a network fault) are reported; every other error
// stays absorbed exactly as before, and a sink that throws can never take down the accept path.
let _localErrnoSink = null;
const LOCAL_ERRNOS = Object.freeze(['EMFILE', 'ENFILE', 'ENOBUFS', 'ENOMEM']);

/** Inject the fd-evidence sink (`(code, site) => void`); `null`/non-function detaches it. */
function setLocalErrnoSink(fn) {
  _localErrnoSink = typeof fn === 'function' ? fn : null;
}

/** Report a local errno to the sink, if any. Returns true when the code was local (and reported). */
function _reportLocalErrno(err, site) {
  const code = err && err.code;
  if (!code || !LOCAL_ERRNOS.includes(code)) return false;
  if (typeof _localErrnoSink === 'function') {
    try {
      _localErrnoSink(code, site);
    } catch {
      // expected: the fd-evidence sink must never be able to take down the accept path.
    }
  }
  return true;
}

/**
 * Install the local-errno reporting on ONE bound server. Extracted so the unit test can
 * drive it with a plain EventEmitter (no listener is ever bound in a test).
 *  - 'error': the one-shot bind outcome was already reported, so a later runtime error stays ABSORBED —
 *    but a LOCAL errno (fd exhaustion) is reported to the sink first. At EMFILE libuv's accept path is
 *    silent, so this is one of the only places the process can say "the box ran out of fds".
 *  - 'tlsClientError': a TLS handshake that dies BEFORE the route dispatches (the classic EMFILE
 *    signature) — report a local errno and ALWAYS destroy the unusable socket, the same shape
 *    lib/model-proxy/native-lead-listener.js uses.
 */
function _attachLocalErrnoReporting(server) {
  server.on('error', (err) => {
    _reportLocalErrno(err, 'lan-listener:error');
    /* REPORT: absorbed after the bind outcome was already reported; the socket-level failure has no caller-facing state. */
  });
  server.on('tlsClientError', (err, socket) => {
    _reportLocalErrno(err, 'lan-listener:tlsClientError');
    try { socket.destroy(); } catch { /* expected: a socket whose handshake already failed is unusable. */ }
  });
}

function _logger(logger) {
  const sink = logger && typeof logger === 'object' ? logger : console;
  return {
    info: typeof sink.info === 'function' ? sink.info.bind(sink) : () => {},
    warn: typeof sink.warn === 'function' ? sink.warn.bind(sink) : () => {},
  };
}

function _trackSocket(row, socket) {
  if (!socket) return;
  // The mark is set on the socket object itself, so every downstream reader (request provenance, the
  // request gate, a future diagnostics surface) sees it without requiring this module.
  socket[LAN_INGRESS] = true;
  row.sockets.add(socket);
  socket.on('close', () => row.sockets.delete(socket));
}

function _attachUpgradeHandler(row) {
  if (!_pendingUpgradeHandler || row.upgradeAttached) return;
  row.server.on('upgrade', _pendingUpgradeHandler);
  row.upgradeAttached = true;
}

/**
 * Install the WebSocket router for the LAN servers — the SAME handler the primary listeners use
 * (`stateSync._handleWebSocketUpgrade`). Called from a later init module than `startLanListeners`,
 * so it also applies to a server created afterwards, and is idempotent per server.
 *
 * @param {Function|null} handler
 * @returns {number} how many live servers already carry a handler
 */
function setLanUpgradeHandler(handler) {
  _pendingUpgradeHandler = typeof handler === 'function' ? handler : null;
  for (const row of _rows) _attachUpgradeHandler(row);
  return _rows.length;
}

/** The live listeners in their public shape — the advertising seam for later slices. */
function currentLanListeners() {
  return _rows.map((row) => Object.freeze({
    ip: row.ip, port: row.port, url: row.url, fingerprint: row.fingerprint, spki: row.spki,
  }));
}

/**
 * Follow-up: the interface registry the LAN listener loaded (`null` before any
 * listener boot). A reader that mirrors this module's own address decision — the wildcard-bind
 * advertiser in `lib/api/machine-pool.js` `_interfaceIps` — uses THIS so its filter/order can never
 * disagree with what the LAN listener bound; `null` means "no registry yet", so it keeps today's
 * raw enumeration.
 */
function currentInterfaceRegistry() {
  return _interfaceRegistry;
}

function _bind(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, host);
    } catch (error) {
      onError(error);
    }
  });
}

function _emptyHandle() {
  return { listeners: [], stop: () => Promise.resolve() };
}

/**
 * The default machine-alert raiser — a best-effort POST to Memda's admin alerts door
 * (`POST /api/memda/alerts`, packages/agent/http/admin-api.js) over the same loopback+token client every
 * other CTM→Memda call uses (lib/memda-client.js#requestJson). `id` is the `service:type` dedup key the
 * store collapses on (`addServiceAlert` replaces the row for the same `{service,type}`). The require is
 * lazy so a process that never raises an alert loads no transport.
 */
function _defaultRaiseMachineAlert({ id, title, detail } = {}) {
  const key = String(id || 'lan-listener:addr_in_use');
  const sep = key.indexOf(':');
  const service = sep > 0 ? key.slice(0, sep) : key;
  const type = sep > 0 ? key.slice(sep + 1) : 'alert';
  return require('./memda-client').requestJson('/api/memda/alerts', {
    method: 'POST',
    body: { id: key, service, type, title: String(title || ''), message: String(detail || '') },
  });
}

/**
 * Raise one bind-failure alert. Best-effort by construction — a throw (sync) or a
 * rejection (async) is swallowed so the bind loop NEVER breaks: an alert is a nicety beside a listener,
 * not a precondition for one. `listenPort` is a port number, never a PEM or a caller value.
 */
function _raiseBindAlert(raiseMachineAlert, listenPort) {
  try {
    const out = raiseMachineAlert({
      id: 'lan-listener:addr_in_use',
      title: 'LAN listener port is in use',
      detail: `The CTM LAN listener could not bind port ${listenPort} (EADDRINUSE), so no LAN address `
        + 'is served until the port is free. Dismiss once it is available, or set CTM_LAN_PORT to a free port.',
    });
    if (out && typeof out.catch === 'function') {
      out.catch(() => { /* expected: a failing alert post is best-effort — the bind loop already moved on. */ });
    }
  } catch { /* expected: a throwing alert reader must never break the bind loop. */ }
}

function _stopRows(rows) {
  for (const row of rows) {
    for (const socket of [...row.sockets]) {
      try { socket.destroy(); } catch { /* expected: a socket that is already gone needs no further release. */ }
    }
    row.sockets.clear();
  }
  return Promise.all(rows.map((row) => new Promise((resolve) => {
    try {
      row.server.close(() => resolve());
    } catch {
      // expected: a server that never bound (`ERR_SERVER_NOT_RUNNING`) or is already closed owns
      // nothing left to release; stop() resolves either way so a shutdown can never hang here.
      resolve();
    }
  })));
}

/**
 * Start the LAN listeners.
 *
 * Enabled only when `CTM_LAN_DIRECT` is on AND this machine holds a pool credential; both
 * refusals return the same empty handle. The TLS material is minted/reused by lib/lan-tls.js for
 * exactly the addresses found here, and every accepted socket is marked
 * `Symbol.for('ctm.ingress.lan')` on both `connection` (the raw TCP socket) and `secureConnection`
 * (the TLS socket a request actually reads).
 *
 * @param {object} input
 * @param {string} input.dataDir `<dataDir>/lan-tls` holds the key/cert pair
 * @param {number} input.primaryPort the actual primary port, for the +10 default
 * @param {Function} input.handler the request handler (the primary's `_ledgeredHttpHandler`)
 * @param {Function} [input.upgradeHandler] the same WS router the primary listeners use
 * @param {Function} [input.hasPool] defaults to `lib/machine-pool.js` `hasPool()`
 * @param {object} [input.logger] defaults to `console`
 * @param {object|Function} [input.networkInterfaces] defaults to `os.networkInterfaces()`
 * @param {number} [input.port] explicit port (0 = OS-assigned); defaults to `CTM_LAN_PORT` / +10
 * @param {string} [input.bindHost] bind every address on this host instead of its own address — the
 *   loopback-bind seam for a fixture on a host that does not own the injected addresses; the
 *   injected address list still decides the SANs and the advertised `url`
 * @param {{hardwareBacked:Function, rank:Function}} [input.interfaceRegistry] the OS interface
 *   registry; defaults to `loadInterfaceRegistry()` over this host's own interfaces, and
 *   is the test seam for a fixture host whose interfaces are not the machine's
 * @param {Function} [input.raiseMachineAlert]: raise ONE dismissible machine-level alert
 *   when an address cannot bind with `EADDRINUSE`, so the owner can see and dismiss why no LAN url is
 *   served. Called at most once per bind-failure episode, best-effort (a throwing/rejecting reader can
 *   never break the bind loop); defaults to `_defaultRaiseMachineAlert` (a POST to Memda's admin alerts
 *   door). The test seam.
 * @returns {Promise<{listeners:Array<{ip:string,port:number,url:string,fingerprint:string,spki:string}>, stop:Function}>}
 */
async function startLanListeners({
  dataDir,
  primaryPort,
  handler,
  upgradeHandler,
  hasPool,
  logger,
  networkInterfaces,
  port,
  bindHost,
  interfaceRegistry,
  raiseMachineAlert,
} = {}) {
  const log = _logger(logger);
  if (typeof handler !== 'function') _fail(LAN_LISTENER_CODES.INPUT_INVALID);
  if (!lanDirectEnabled()) return _emptyHandle();
  const poolGate = typeof hasPool === 'function'
    ? hasPool
    : () => {
      try {
        return !!require('./machine-pool').getMachinePool().hasPool();
      } catch {
        return false; // expected: a pool store that cannot be read holds no credential, so it grants no LAN listener.
      }
    };
  let poolPresent = false;
  try {
    poolPresent = !!poolGate();
  } catch {
    poolPresent = false; // expected: a throwing pool reader is "no pool" here, never a boot failure.
  }
  if (!poolPresent) return _emptyHandle();

  // The OS's own registry decides which of this machine's addresses a peer can reach. It
  // is loaded with this host's OWN interface names, so an interface name that is not part of this
  // host's enumeration (a test fixture's injected table, an interface that vanished) stays UNKNOWN
  // and is kept, never silently dropped.
  const registry = interfaceRegistry || await loadInterfaceRegistry();
  // Follow-up: remember it for `currentInterfaceRegistry()` (the same rule the LAN
  // listener bound under), so the wildcard-bind advertiser drops docker0/VM bridges too.
  _interfaceRegistry = registry;
  const addresses = listLanAddresses(networkInterfaces, { registry });
  if (!addresses.length) {
    // The ONE empty-handle path that used to say nothing at all — the state of a machine that
    // shows a code but advertises no LAN url, which no log could explain because there
    // was no line to read. Counts and interface NAMES only, never an address (the same rule
    // lib/lan-tls.js keeps for its own line). Every other empty answer below already reports itself.
    log.warn(`[lan-listener] no LAN listener: no address to serve (interfaces=${_interfaceNames(networkInterfaces)}, registryKnown=${!!(registry && registry.known)})`);
    return _emptyHandle();
  }

  if (typeof upgradeHandler === 'function') _pendingUpgradeHandler = upgradeHandler;

  let material;
  try {
    material = await ensureLanTlsMaterial({
      dataDir,
      ips: addresses.map((entry) => entry.address),
      hostname: os.hostname(),
    });
  } catch {
    // A machine that cannot mint or read its LAN leaf serves no LAN listener; the primary listener
    // and everything else are unaffected.
    log.warn('[lan-listener] no LAN listener: TLS material unavailable');
    return _emptyHandle();
  }

  const listenPort = resolveLanPort({ port, override: lanPortOverride(), primaryPort });
  const rows = [];
  // At most ONE alert per start (a bind-failure episode), however many addresses fail.
  const alertRaiser = typeof raiseMachineAlert === 'function' ? raiseMachineAlert : _defaultRaiseMachineAlert;
  let alertRaised = false;
  for (const entry of addresses) {
    const server = https.createServer({ key: material.keyPem, cert: material.certPem }, handler);
    // low-connectivity: peers keep pinned sockets warm for PEER_KEEPALIVE_IDLE_MS (60 s); Node's
    // 5 s default keepAliveTimeout would close them between 15 s polls. headersTimeout stays above it.
    server.keepAliveTimeout = 65_000; server.headersTimeout = 66_000;
    const row = { ip: entry.address, port: listenPort, url: '', fingerprint: material.fingerprint, spki: material.spki, server, sockets: new Set(), upgradeAttached: false };
    server.on('connection', (socket) => _trackSocket(row, socket));
    server.on('secureConnection', (socket) => _trackSocket(row, socket));
    _attachUpgradeHandler(row);
    try {
      await _bind(server, listenPort, typeof bindHost === 'string' && bindHost ? bindHost : entry.address);
    } catch (error) {
      // One skipped address, one line, and boot continues: the rest of the pool's addresses (and
      // every other listener) are unaffected. The errno is the only diagnostic — never a PEM.
      try { server.close(); } catch { /* expected: a server whose bind just failed never accepted a connection, so there is nothing to release. */ }
      log.warn(`[lan-listener] bind failed ip=${entry.address} syscall=${(error && error.code) || 'unknown'} (skipped)`);
      // An occupied port is not a transient log line — the owner gets NO LAN url until it
      // is free, and nothing else tells them. Raise ONE dismissible machine alert per episode, best-effort.
      if ((error && error.code) === 'EADDRINUSE' && !alertRaised) {
        alertRaised = true;
        _raiseBindAlert(alertRaiser, listenPort);
      }
      continue;
    }
    const bound = server.address();
    row.port = bound && Number.isInteger(bound.port) ? bound.port : listenPort;
    row.url = `https://${entry.address}:${row.port}`;
    _attachLocalErrnoReporting(server);
    rows.push(row);
    log.info(`[lan-listener] serving https on ${entry.address}:${row.port}`);
  }

  _rows = rows;
  if (!rows.length) log.warn('[lan-listener] no address could be bound; no LAN listener is serving');
  let stopping = null;
  return {
    listeners: currentLanListeners(),
    /** Idempotent, never rejects: destroy this handle's sockets, close its servers, clear the snapshot. */
    stop: () => {
      if (!stopping) {
        stopping = _stopRows(rows).then(() => {
          if (_rows === rows) _rows = [];
        });
      }
      return stopping;
    },
  };
}

module.exports = {
  LAN_INGRESS,
  LAN_MACHINES_ONLY_CODE,
  LAN_LISTENER_CODES,
  MACHINE_PRINCIPAL_SOURCES,
  LanListenerError,
  isPrivateLanIPv4,
  listLanAddresses,
  resolveLanPort,
  isLanIngressSocket,
  isMachinePrincipal,
  lanMachinesOnlyRefusal,
  LAN_FIRST_CONTACT_ROUTES,
  isLanFirstContactRoute,
  LOCAL_ERRNOS,
  setLocalErrnoSink,
  _attachLocalErrnoReporting,
  startLanListeners,
  currentLanListeners,
  currentInterfaceRegistry,
  setLanUpgradeHandler,
};
