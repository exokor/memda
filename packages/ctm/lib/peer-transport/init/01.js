'use strict';
const S = require('../state');
const noteSocket = require('../parts/01-note-socket');
const POOL_BEARER_PREFIX = 'ctmpool1_';
const AUTHORIZATION_HEADER = 'authorization';
const SYNC_PEER_HEADER = 'x-ctm-sync-peer';
const PIN_HANDSHAKE_TIMEOUT_MS = 10_000;
const PEER_DIAL_HANDSHAKE_MS = 10_000;
const LAN_KEY_PROOF_TIMEOUT_MS = 3000;
const PEER_KEEPALIVE_IDLE_MS = 60_000;
const PEER_KEEPALIVE_MAX_SOCKETS = 4;



// The ONE
// transport helper every peer dial that can walk a LAN-first url list goes through — the registry
// probes (lib/machine-registry/parts/01-probe-agent.js), the HTTP forward
// (lib/remote-machine-proxy.js), the live-view WebSocket prologue (lib/remote-machine-create.js)
// and the owner channel (lib/owner-machine-channel.js).
//
// TWO RULES, and nothing else:
//
//   1. An `https:` dial to a PRIVATE LAN host (RFC1918 IPv4: not loopback, not the
//      tailnet's 100.64/10, not link-local, never a NAME) is dialled ONLY against the pin the
//      machine's own row publishes (`row.lanTls = { fingerprint, spki?, urls }`). No pin ⇒
//      the dial is refused `machine_tls_pin_missing` and no socket is opened; a pin that does not
//      match the peer's leaf ⇒ `machine_tls_pin_mismatch` DURING the handshake, so not one HTTP byte
//      is sent. The pin follows the KEY — a row's `spki` (`sha256(SPKI DER)`) accepts a same-key
//      re-issue, and a legacy row that only carries `fingerprint` (`sha256(cert DER)`) still works.
//   2. An `http:` dial to such a host that carries a peer credential (the pool bearer or
//      the `X-CTM-Sync-Peer` peer identity — the two things
//      lib/remote-machine-create.js::buildPeerControlHeaders builds) is refused
//      `machine_plaintext_refused` BEFORE connecting. A plaintext LAN dial that carries no
//      credential is nobody's business here and is left completely alone.
//
// Everything else — loopback, `<name>.localhost` forward rows, tailnet names, public origins — is
// handed to the caller's own fetch untouched: this module never re-routes a dial, it only decides
// whether a PRIVATE LAN dial may happen and how it is verified.
//
// WHY A `createConnection` HOOK AND NOT ONLY `checkServerIdentity` (MEASURED, Node v25.2.1 — the
// repo pin): `internal/tls/wrap` runs
//     let verifyError = this._handle.verifyError();
//     if (!verifyError && !this.isSessionReused()) verifyError = options.checkServerIdentity(hostname, cert);
// and a SELF-SIGNED leaf always leaves `verifyError` non-null, so with `rejectUnauthorized:false` on
// a self-signed peer `checkServerIdentity` is NEVER CALLED and the dial succeeds unverified
// (measured: 0 calls, the server handler ran, 200). Supplying the leaf as `ca` is not available
// either — the pin is a fingerprint, not a PEM. So the pin is enforced in the connection factory:
// the socket is handed to the HTTP/WS layer only after `secureConnect` proved the fingerprint, and a
// mismatch destroys it first. `checkServerIdentity` is still passed (defense in depth for a pool
// thread that ever supplies `ca`), and it is the comparator this module exports.
//
// Leaf module: no require-time I/O, no clock, no state, no new dependency (`undici` is not
// and must not become one); adds only the `node:crypto` builtin, for the SPKI digest a mismatch
// reports.




// The pinned dial carries a STREAMING
// request body (lib/peer-stream-forward.js sends a web ReadableStream with `duplex:'half'`) and hands
// its answer back as a web ReadableStream (`_fetchLikeResponse.body`), so the two converters are the
// only stream surface this module needs — no dependency, both are builtins.
{ const __split_t = require('node:stream'); S.Readable = __split_t.Readable; }

// The LAN-address classifier, from the shared PURE leaf — never from lib/lan-listener.js: the
// listener is the HTTPS SERVER side (it pulls lib/lan-tls.js and its native-lead TLS authority),
// and the dialer needs nothing from it but this predicate (see lib/lan-shared.js).
{ const __split_t = require('../../lan-shared'); S.isPrivateLanIPv4 = __split_t.isPrivateLanIPv4; }
{ const __split_t = require('../../peer-request-status'); S.peerErrorStatus = __split_t.peerErrorStatus; }
// The per-origin
// demotion/backoff store (lib/peer-request-status.js) — the ONE reader `_pinnedFetch` consults before it
// opens a socket and records after it fails, so no purpose patches its own retry loop.
{ const __split_t = require('../../peer-request-status'); S.originStatus = __split_t; }
// Mesh dials are pinned DIRECT by construction — a user's
// overseas proxy must never hairpin a peer/LAN dial. `directAgent`/`egressProxyActive` are the ONE
// primitive; with no active proxy nothing here changes.
{ const __split_t = require('@memda/shared/network/egress-proxy'); S.directAgent = __split_t.directAgent; S.egressProxyActive = __split_t.egressProxyActive; }
// Low-connectivity:
// the keep-alive flag and the per-box budget. Both are dependency LEAVES (env-flags -> the shared core;
// link-quality-wiring -> env-flags, link-quality, relay-link-state), so this module stays acyclic. The keep-alive PREDICATE is taken by name, not as the module object: a split state may call only lib/env-flags' three accessors.
{ const __split_t = require('../../env-flags'); S.peerKeepAliveEnabled = __split_t.peerKeepAliveEnabled; }
S.lqWiring = require('../../link-quality-wiring');

// The finite refusal vocabulary. Fixed strings; no path, host or credential ever
// appears in one.
S.PEER_TRANSPORT_CODES = Object.freeze({
  TLS_PIN_MISMATCH: 'machine_tls_pin_mismatch',
  TLS_PIN_MISSING: 'machine_tls_pin_missing',
  PLAINTEXT_REFUSED: 'machine_plaintext_refused',
  // A caller's own deadline expired BEFORE the socket was handed to HTTP, so
  // not one request byte was written — a PRE-WIRE refusal the peer lane may fall through (the whole
  // point of the connect budget: one dead address must never spend the call's whole budget).
  CONNECT_DEADLINE: 'machine_connect_deadline',
  // This origin failed unreachably and is inside its backoff window (lib/peer-request-status.js),
  // so the dial is refused BEFORE a socket is opened — a request whose only candidate is demoted fails
  // fast instead of spending the 3 s deadline again. Cleared by a completed handshake + response.
  ORIGIN_DEMOTED: 'machine_origin_demoted',
  // The capture-only proof dial's own refusals — a non-LAN origin, and a request
  // that would carry a peer credential (the proof is public; it must never ride an authenticated dial).
  TLS_CAPTURE_NOT_LAN: 'machine_tls_capture_not_lan',
  TLS_CAPTURE_CREDENTIAL_REFUSED: 'machine_tls_capture_credential_refused',
  // ... and its two bounded-failure codes: a handshake that outlived `timeoutMs`, and a
  // reply body past the cap. Both are the dial's own, so neither can be confused with a peer verdict.
  TLS_CAPTURE_TIMEOUT: 'machine_tls_capture_timeout',
  TLS_CAPTURE_OVERSIZE: 'machine_tls_capture_oversize',
});

// The pool bearer's prefix — lib/machine-pool.js's TOKEN_PREFIX, spelled out here on purpose: this
// module is a dial-path leaf and must not pull the pool store (and its DB read path) in to read one
// string. The header NAMES are the ones the peer callers really write (see buildPeerControlHeaders).





// Idle deadline for a pinned TLS handshake (connect + hello), so a black-holed LAN peer frees its
// socket instead of waiting on the OS connect timeout.

// The FLOOR a connect budget may never fall below (a dial that is not given a
// fair chance is not a dial), and the ceiling (the idle deadline above).

// The pinned handshake ceiling for one box — today's 10 s as the floor, 5 RTO when the
// box's link is measured, capped at 30 s. Flag off / unmeasured => exactly PIN_HANDSHAKE_TIMEOUT_MS.
S.PIN_HANDSHAKE_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });
// Every peer WebSocket dial is bounded — a
// dial that never completes its opening handshake must fail as an ordinary close instead of holding
// the kernel's SYN retries (131 s on Linux). ws hands `handshakeTimeout` to http.request's `timeout`,
// which covers the TCP connect.

// The two schemes a pinned dial can be spelled in (the ws lane derives its url from the row's https
// one), folded to one family so a pin published for an address matches every dial of that address.
S.HANDSHAKE_SCHEMES = Object.freeze({
  'http:': 'http:',
  'https:': 'https:',
  'ws:': 'http:',
  'wss:': 'https:',
});

// The LAN identity-proof dial's path, deadline and body cap.



// The keep-alive pinned agent.
// One `https.Agent` per (origin, pin) whose `createConnection` is the pin factory, so a reused socket
// is one whose leaf was proved when it was opened and a socket that fails the pin never reaches the
// free list. An idle pooled socket closes after PEER_KEEPALIVE_IDLE_MS — shorter than the relay's 1 h
// idle, longer than the 15 s poll cadence — and its tunnel (if it rode one) closes with it.




// Bounded: the least-recently-used agent is destroyed (its free sockets with it) past this many keys.

// The request-option keys that carry the per-request pin factory and abort signal to the agent's
// `createConnection` (node:http copies request options into the agent's socket options verbatim).


// A pooled answer whose Content-Length is at most this is read into memory as it arrives, so a caller
// that drops an error body unread never pins a pooled socket. Larger bodies stream exactly as before.
S.KEEPALIVE_PREBUFFER_MAX_BYTES = 64 * 1024;
// Safety: a pooled body the caller has not started reading 5 s after its headers frees its socket
// (a destroyed socket costs one handshake later; a held one stalls every request past maxSockets).

S.LAN_KEY_PROOF_MAX_BYTES = 64 * 1024;
// Low-connectivity: the proof dial's budget shape (floor LAN_KEY_PROOF_TIMEOUT_MS).
S.LAN_KEY_PROOF_BUDGET = Object.freeze({ rtts: 3, ceilingMs: 15_000 });

/**
 * "The SPKI hash of this leaf" — the ONE implementation in the tree,
 * kept under its branch name as a thin alias of `certificateSpkiSha256` above (main named the
 * same function), because `lib/api/machine-directory-pairing.js` derives the pairing join record's
 * stored `spki` from the presented leaf of the handshake that PROVED the fingerprint.
 *
 * @param {object|null} peerCert a `getPeerCertificate()`/`checkServerIdentity` certificate
 * @returns {string} the 64-hex lowercase SPKI hash, or '' when no parseable leaf was presented
 */
S.presentedSpki = noteSocket.certificateSpkiSha256;

// The PATH LAYER seam. `null` — the
// default, and the value every caller sees until boot installs one — keeps this module exactly the
// single pinned dial it is today. lib/peer-path.js `install()` sets it; this
// module never requires that module (both stay dependency leaves).
//
//   fn(origin, { signal, budgetMs }) -> null | { attempts: Array<Promise<Duplex>>, record(i),
//                                              noteDirectFailed(), dispose() }
//
// The path layer owns the TIMING (the 300 ms happy-eyeballs stagger), the via order and the
// path table; THIS module owns the race and the pin check — so `_pinMatches` runs once, on every path,
// and a tunnel that presents a different key fails exactly as a direct dial to it would.
S._tunnelDialer = null;

// Which failure is the dial's answer when EVERY path failed. The most SPECIFIC code wins — a pin
// mismatch is a statement about identity, the connect deadline about the caller's own budget, and the
// idle handshake timeout is the fallback. An abort that reached the handshake outranks all three while
// the caller's signal is aborted (the caller's TIMEOUT is what its sites match on).
S._FAILURE_RANK = Object.freeze({
  [S.PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH]: 4,
  [S.PEER_TRANSPORT_CODES.CONNECT_DEADLINE]: 3,
  machine_tls_handshake_timeout: 2,
});

// ---------------------------------------------------------------------------------------------
// The per-request line, and the socket
// facts it reads (which path the pinned socket won on, and how long its connect phase took).
// ---------------------------------------------------------------------------------------------

S._socketPath = new WeakMap(); // pinned TLS socket -> 'direct' | 'tunnel'
S._socketConnectMs = new WeakMap();



S._peerRequestLog = (line) => console.log(line);

// ---------------------------------------------------------------------------------------------
// The keep-alive pinned agents.
// ---------------------------------------------------------------------------------------------

S._keepAliveAgents = new Map();

/** The PATH LAYER's name for `dropPinnedAgents` — a `path-changed` flushes this origin's keep-alive pool so no request rides a socket from the old path. Same one loop, same per-origin key; idempotent, returns the count dropped. */
S.dropKeepAliveAgentsForOrigin = noteSocket.dropPinnedAgents;

S.__module.exports = {
  PEER_TRANSPORT_CODES: S.PEER_TRANSPORT_CODES,
  POOL_BEARER_PREFIX,
  AUTHORIZATION_HEADER,
  SYNC_PEER_HEADER,
  carriesPeerCredential: noteSocket.carriesPeerCredential,
  isPrivateLanHost: noteSocket.isPrivateLanHost,
  pinFor: noteSocket.pinFor,
  // The KEY pin, beside the fingerprint `pinFor` answers (the main lane's name).
  spkiPinFor: noteSocket.spkiPinFor,
  // The branch's name for the ONE SPKI hash — a thin alias of `certificateSpkiSha256`, kept
  // because lib/api/machine-directory-pairing.js derives the join record's stored `spki` through it.
  presentedSpki: S.presentedSpki,
  rowForOrigin: noteSocket.rowForOrigin,
  createRowPinnedFetch: noteSocket.createRowPinnedFetch,
  checkPinnedIdentity: noteSocket.checkPinnedIdentity,
  pinnedDialOptions: noteSocket.pinnedDialOptions,
  // The path-layer seam — lib/peer-path.js `install()` sets it, tests null it.
  setTunnelDialer: noteSocket.setTunnelDialer,
  // Connect-phase seam: the pinned connection FACTORY itself, exposed so a test can drive the
  // direct-vs-tunnel race at this level (no `fetch` in the path). Production reaches it only through
  // `pinnedDialOptions` below — the same call, byte-for-byte; this export adds no behaviour.
  _pinnedCreateConnection: noteSocket._pinnedCreateConnection,
  connectBudgetMs: noteSocket.connectBudgetMs,
  // Low-connectivity
  pinHandshakeCeilingMs: noteSocket.pinHandshakeCeilingMs,
  keepAliveEnabled: noteSocket.keepAliveEnabled,
  pinnedKeepAliveAgent: noteSocket.pinnedKeepAliveAgent,
  dropPinnedAgents: noteSocket.dropPinnedAgents,
  dropPinnedAgentsForRow: noteSocket.dropPinnedAgentsForRow,
  // The path layer's own name for the same drop.
  dropKeepAliveAgentsForOrigin: S.dropKeepAliveAgentsForOrigin,
  PEER_KEEPALIVE_IDLE_MS,
  PEER_KEEPALIVE_MAX_SOCKETS,
  PIN_HANDSHAKE_TIMEOUT_MS,
  LAN_KEY_PROOF_TIMEOUT_MS,
  _setPeerRequestLogForTests: noteSocket._setPeerRequestLogForTests,
  _keepAliveAgentForTests: noteSocket._keepAliveAgentForTests,
  _resetKeepAliveForTests: noteSocket._resetKeepAliveForTests,
  peerFetch: noteSocket.peerFetch,
  fetchLanKeyProof: noteSocket.fetchLanKeyProof,
  peerWsOptions: noteSocket.peerWsOptions,
  boundedPeerWsOptions: noteSocket.boundedPeerWsOptions,
  PEER_DIAL_HANDSHAKE_MS,
};