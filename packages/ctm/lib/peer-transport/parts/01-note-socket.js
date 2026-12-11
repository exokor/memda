'use strict';
const S = require('../state');
// The per-origin demotion/backoff store (a leaf). Consulted/recorded in `_pinnedFetch`, the ONE
// dial function every purpose goes through, so a dead LAN origin is not re-dialled every few seconds.
const originStatus = require('../../peer-request-status');
// The persisted per-peer × stream × direction × via byte ledger. `_pinnedFetch` is the ONE dial
// every purpose goes through, so the `[peer-request]` line is the one place a dial's bytes are noted.
const { noteBytes } = require('../../peer-traffic-accounting');
// The relay-traffic byte counter — `classifyVia` (how a dial travelled) and the
// request/response counting pass-throughs — lives in its own ordinary module, because this part sits
// against the 1,500-line cap and the counter is not a split part. The part hands it its OWN url/host/
// body rules at `relayCount` below, so each rule keeps ONE implementation; the counter requires
// `member-dial-candidates` for the relay-hostname source.
const { createRelayCounter } = require('../../peer-relay-count');
// The ONE decode for a `content-encoding: gzip` body on this raw `https.request` dial — global
// fetch (undici) decodes natively, this transport does not (packages/shared/network/gzip-response.js).
const { isGzipCoded, decodeGzipReadable } = require('@memda/shared/network/gzip-response');
// The ONE revalidating cache a `peerFetch(..., {revalidate:true})` dial
// asks with If-None-Match, so a probe leg against an unchanged box transfers no body.
const { createRevalidatingCache } = require('../../revalidating-cache');
const crypto = require('node:crypto');
const https = require('node:https');
const tls = require('node:tls');
const AUTHORIZATION_HEADER = 'authorization';
const SYNC_PEER_HEADER = 'x-ctm-sync-peer';
const BEARER_POOL_RE = /^bearer\s+ctmpool1_/i;
const PIN_RE = /^[0-9a-f]{64}$/;
const PIN_HANDSHAKE_TIMEOUT_MS = 10_000;
const PIN_CONNECT_FLOOR_MS = 250;
const PEER_DIAL_HANDSHAKE_MS = 10_000;
const LAN_KEY_PROOF_PATH = '/api/machine-pairing/lan-key-proof';
const LAN_KEY_PROOF_TIMEOUT_MS = 3000;
const PEER_KEEPALIVE_IDLE_MS = 60_000;
const PEER_KEEPALIVE_MAX_SOCKETS = 4;
const PEER_KEEPALIVE_MAX_FREE_SOCKETS = 2;
const PEER_KEEPALIVE_TCP_MS = 15_000;
const PEER_KEEPALIVE_MAX_AGENTS = 64;
const KEEPALIVE_FACTORY_OPTION = 'ctmPinnedFactory';
const KEEPALIVE_SIGNAL_OPTION = 'ctmPinnedSignal';
const KEEPALIVE_UNREAD_BODY_RELEASE_MS = 5_000;
const PURPOSE_MAX = 40;



/** The idle handshake ceiling on `path` ('direct' | 'via:<id>') to `row`'s box — that path's own estimate, 10 s while it is unmeasured; no path => the per-box estimate. */
function pinHandshakeCeilingMs(row, path = '') {
  const id = row && typeof row === 'object' ? (row.instanceId || row.instance_id || '') : '';
  return S.lqWiring.linkBudgetMs(id, PIN_HANDSHAKE_TIMEOUT_MS, S.PIN_HANDSHAKE_BUDGET, path ? { path } : null);
}

/**
 * The connect-phase budget for ONE pinned dial, derived from the caller's
 * remaining budget. HALF the remaining time, clamped to [250 ms, PIN_HANDSHAKE_TIMEOUT_MS], so a dead
 * first address can never spend a whole call: the walk still has at least half its budget for the next
 * candidate and the relay (the RFC 8305 "bounded per-attempt delay" principle, adapted — NOT parallel
 * racing). A non-finite/absent value floors at 250 ms rather than opening unbounded.
 *
 * @param {number} remainingMs the caller's remaining budget
 * @returns {number} milliseconds a pinned connect phase may spend
 */
function connectBudgetMs(remainingMs, ceilingMs = PIN_HANDSHAKE_TIMEOUT_MS) {
  const remaining = Number(remainingMs);
  const finite = Number.isFinite(remaining) ? remaining : 0;
  // The ceiling is the box's handshake budget (`pinHandshakeCeilingMs`); absent => today's 10 s.
  const ceiling = Number(ceilingMs) > 0 ? Number(ceilingMs) : PIN_HANDSHAKE_TIMEOUT_MS;
  return Math.min(ceiling, Math.max(PIN_CONNECT_FLOOR_MS, Math.floor(finite / 2)));
}

function transportError(code, fields) {
  return Object.assign(new Error(code), { code }, fields);
}

/**
 * sha256 of the
 * certificate's SubjectPublicKeyInfo, 64 lowercase hex — the identity that SURVIVES a re-issue on the
 * same key (a SAN or subject change mints a new DER but the same SPKI), which is why the pin a
 * mismatch reports is this and not the whole-certificate digest.
 *
 * Built from the leaf's DER (`cert.raw`, the `tls.TLSSocket#getPeerCertificate` shape) through
 * `X509Certificate` — NEVER `cert.pubkey`, which is the raw EC point rather than its DER SPKI
 * wrapper, and never a PEM re-encode of a certificate this side did not store. `''` when the leaf
 * cannot be parsed (a peer that presented nothing at all): the mismatch stands, and an empty digest
 * is the honest answer about a certificate that does not exist.
 */
function certificateSpkiSha256(cert) {
  try {
    const der = cert && cert.raw;
    if (!der) return '';
    const x509 = new crypto.X509Certificate(der);
    return crypto.createHash('sha256').update(x509.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  } catch {
    return ''; // expected: an unparsable/absent leaf has no SPKI — the caller still gets the mismatch code
  }
}

/**
 * The two PUBLIC identity values every `machine_tls_pin_mismatch` carries about the leaf it saw —
 * no secret, no host and no credential, so the code can travel to a log line or the Machines card
 * unchanged. `presentedFingerprint` is normalized in the module's own spelling (separators stripped,
 * lowercase), so it compares directly against a pin written either way.
 */
function _pinMismatchFields(cert) {
  return {
    presentedSpki: certificateSpkiSha256(cert),
    presentedFingerprint: _normalizeFingerprint(cert && cert.fingerprint256),
  };
}

function _parse(url) {
  try {
    return new URL(String(url === undefined || url === null ? '' : url));
  } catch {
    return null; // expected: an unparsable url is never a LAN dial — the caller's own path dials it
  }
}

/** `scheme://host[:port]`, lowercased — the form both a pin's url list and a dial url are compared in. */
function _originOf(url) {
  const parsed = _parse(url);
  if (!parsed) return '';
  // A `wss:` url and the `https:` url it was derived from name the SAME TLS endpoint (the live-view
  // lane builds one from the other, keeping host and port), so both spellings of an address resolve
  // to one origin — otherwise a peer's pin, published for its https url, could never match its ws one.
  const scheme = S.HANDSHAKE_SCHEMES[parsed.protocol];
  if (!scheme) return ''; // a url this module does not dial carries no pinned origin
  return `${scheme}//${parsed.host}`.toLowerCase();
}

/** `AA:BB:…` and `aabb…` are the same fingerprint: strip the separators and lowercase. */
function _normalizeFingerprint(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[\s:]/g, '').toLowerCase();
}

/**
 * One header, whatever shape the caller holds it in (`Headers`, a `[[name, value]]` array, or a
 * plain object) — the three shapes the fetch/ws/`node:https` call sites in this tree use.
 */
function _headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    try {
      return String(headers.get(name) === undefined || headers.get(name) === null ? '' : headers.get(name));
    } catch {
      return ''; // expected: a Headers-like object that throws on read carries no readable value
    }
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === wanted) return String(pair[1] === undefined || pair[1] === null ? '' : pair[1]);
    }
    return '';
  }
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === wanted) {
      const value = headers[key];
      return String(value === undefined || value === null ? '' : value);
    }
  }
  return '';
}

/** Does this dial present a peer credential? The pool bearer, or the peer identity header. */
function carriesPeerCredential(headers) {
  if (BEARER_POOL_RE.test(_headerValue(headers, AUTHORIZATION_HEADER).trim())) return true;
  return _headerValue(headers, SYNC_PEER_HEADER).trim() !== '';
}

/**
 * Is this hostname a PRIVATE LAN IPv4 (RFC1918) — the only hosts a pinned dial, or a plaintext
 * refusal, is about? Loopback, the tailnet's 100.64/10, link-local, IPv6, public addresses and
 * names all answer false, so every existing dial keeps the transport it has today.
 */
function isPrivateLanHost(hostname) {
  return S.isPrivateLanIPv4(String(hostname === undefined || hostname === null ? '' : hostname).trim());
}

/**
 * The pin for `url` from a machine row — the row's 64-hex LAN fingerprint, but ONLY when
 * the url's origin is one of the urls that fingerprint was published FOR (`row.lanTls.urls`). A url
 * the advertisement does not name carries no pin: a pin is evidence about ONE address, never about a
 * machine in general, so it can neither be sent to a host the peer did not advertise nor used to
 * bless a different port.
 *
 * This is the LEGACY certificate pin and keeps its historical
 * shape — a bare 64-hex string, `''` when the row pins nothing for this origin. The KEY pin
 * (`sha256(SPKI DER)`, the identity that survives a same-key re-issue) rides BESIDE it as
 * `spkiPinFor` below; the two are threaded together by `pinnedDialOptions` into the one
 * `{ fingerprint, spki }` identity a pinned dial compares against (`_pinFields`).
 *
 * @returns {string} the 64-hex lowercase pin, or '' when the row pins nothing for this origin
 */
function pinFor(url, row) {
  const block = row && typeof row === 'object' ? row.lanTls : null;
  if (!block || typeof block !== 'object') return '';
  const pin = String(block.fingerprint === undefined || block.fingerprint === null ? '' : block.fingerprint).trim().toLowerCase();
  if (!PIN_RE.test(pin)) return '';
  const wanted = _originOf(url);
  if (!wanted) return '';
  for (const advertised of Array.isArray(block.urls) ? block.urls : []) {
    if (_originOf(advertised) === wanted) return pin;
  }
  return '';
}

/**
 * The SPKI pin for `url` from a machine row — the row's 64-hex `lanTls.spki`, scoped to
 * `row.lanTls.urls` EXACTLY as `pinFor` scopes the fingerprint (a pin is evidence about ONE address).
 * OPTIONAL: a legacy row carries none, and a present-but-malformed value (not 64 lowercase hex) is
 * dropped — `''` — never treated as a pin, so the row keeps its fingerprint block unchanged.
 *
 * @returns {string} the 64-hex lowercase SPKI pin, or '' when the row pins no key for this origin
 */
function spkiPinFor(url, row) {
  const block = row && typeof row === 'object' ? row.lanTls : null;
  if (!block || typeof block !== 'object') return '';
  const spki = String(block.spki === undefined || block.spki === null ? '' : block.spki).trim().toLowerCase();
  if (!PIN_RE.test(spki)) return '';
  const wanted = _originOf(url);
  if (!wanted) return '';
  for (const advertised of Array.isArray(block.urls) ? block.urls : []) {
    if (_originOf(advertised) === wanted) return spki;
  }
  return '';
}

/**
 * The two identity fields a pinned dial compares against, from either shape a caller may hold —
 * a bare fingerprint string (the historical `checkPinnedIdentity(pin)` contract, kept verbatim), or
 * the internal `{ fingerprint, spki }` block `pinnedDialOptions` threads through. A
 * malformed/absent spki normalizes to `''` (the fingerprint fallback), never to a value that compares.
 */
function _pinFields(pin) {
  const source = pin && typeof pin === 'object' ? pin : { fingerprint: pin };
  const fingerprint = _normalizeFingerprint(source.fingerprint);
  const raw = String(source.spki === undefined || source.spki === null ? '' : source.spki).trim().toLowerCase();
  return { fingerprint, spki: PIN_RE.test(raw) ? raw : '' };
}

/**
 * Does this certificate satisfy the pin? A pinned SPKI wins when present (a row with spki
 * that presents a different key is a mismatch even if the fingerprint matches — it cannot happen
 * honestly, so it fails closed); otherwise the legacy fingerprint equality is the whole rule.
 */
function _pinMatches(fields, cert) {
  if (fields.spki) return certificateSpkiSha256(cert) === fields.spki;
  return fields.fingerprint !== '' && _normalizeFingerprint(cert && cert.fingerprint256) === fields.fingerprint;
}

/**
 * The row a dial url belongs to, found by ORIGIN — the same `_originOf` fold `pinFor`
 * compares in, so a pin published for one spelling of an address matches every dial of that address.
 *
 * Two passes, in this order:
 *   1. the row whose `lanTls.urls` advertises this origin — the row that carries the PIN, so the row
 *      a pinned dial must be verified against;
 *   2. failing that, the first row whose `url`, or any entry in `urls` (a string, or an object with
 *      `.url`), has this origin — the plain advertisement, for a caller that wants a row at all.
 * No row for the origin ⇒ null, and a LAN https dial with no row is still refused by peerFetch.
 *
 * @param {Array<object>|null} rowList the registry rows
 * @param {string} url the dial url (its origin is what is looked up)
 * @returns {object|null}
 */
function rowForOrigin(rowList, url) {
  const rows = Array.isArray(rowList) ? rowList : [];
  const wanted = _originOf(url);
  if (!wanted) return null;
  for (const row of rows) {
    const block = row && typeof row === 'object' ? row.lanTls : null;
    for (const advertised of block && typeof block === 'object' && Array.isArray(block.urls) ? block.urls : []) {
      if (_originOf(advertised) === wanted) return row;
    }
  }
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (_originOf(row.url) === wanted) return row;
    for (const entry of Array.isArray(row.urls) ? row.urls : []) {
      if (_originOf(entry && typeof entry === 'object' ? entry.url : entry) === wanted) return row;
    }
  }
  return null;
}

/**
 * The row-pinned fetch a COMPOSITION ROOT injects — `peerFetch` with the row
 * `rowForOrigin` finds for the dial's origin, so a caller that holds only a URL (11 of the 13 sites
 * in the call tree) still dials through the pin. Everything `peerFetch` decides is unchanged: a non-LAN or
 * non-https url passes to `fetchImpl` (peerFetch's own default — `globalThis.fetch` — when none is
 * given) and a LAN https url with no matching row is refused `machine_tls_pin_missing`.
 *
 * `rows` is read ONCE PER CALL (the registry list is the cached one, and a row registered mid-run must
 * be visible without a restart); a `rows()` that throws is treated as `[]`. `fetchImpl`/`isLanHost`
 * are resolved per call by `peerFetch` itself — a null `fetchImpl` means its default, always.
 *
 * @param {{rows: () => Array<object>, fetchImpl?: Function|null, isLanHost?: Function|null}} deps
 * @returns {(url: string, init?: object) => Promise<object>}
 */
function createRowPinnedFetch({ rows, fetchImpl = null, isLanHost = null } = {}) {
  const safeRows = () => {
    if (typeof rows !== 'function') return [];
    try {
      const list = rows();
      return Array.isArray(list) ? list : [];
    } catch {
      return []; // expected: an unreadable registry pins nothing — peerFetch's own refusal is the answer
    }
  };
  return (url, init = {}) => peerFetch(url, init, { row: rowForOrigin(safeRows(), url), fetchImpl, isLanHost });
}

/**
 * The `checkServerIdentity(host, cert)` comparator for `pin` — `undefined` on a match, and
 * the fixed `machine_tls_pin_mismatch` error otherwise. `pin` is either a bare fingerprint (the
 * historical contract) or the internal `{ fingerprint, spki }` block; when it carries an spki the
 * presented key is compared against it, otherwise the NORMALIZED `cert.fingerprint256` (`:` stripped,
 * lowercased) is, so a pin stored or reported in either spelling verifies identically.
 */
function checkPinnedIdentity(pin) {
  const wanted = _pinFields(pin);
  return function checkServerIdentity(hostname, cert) {
    if (_pinMatches(wanted, cert)) return undefined;
    // The refusal names the key that answered, so a caller can say "the LAN key changed"
    // instead of "unreachable" (the `cert` here is the PeerCertificate `tls` hands the comparator).
    return transportError(S.PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH, _pinMismatchFields(cert));
  };
}

/**
 * The test seam (and the boot composition point). A function wins; anything else — including
 * `null` — restores the direct-only pinned dial.
 *
 * @param {Function|null} fn
 */
function setTunnelDialer(fn) {
  S._tunnelDialer = typeof fn === 'function' ? fn : null;
}

/**
 * Does the installed path layer have a tunnel plan with at least one PROVEN via for `origin`? A
 * NO-DIAL question — it builds no plan and starts no attempt — so the demotion gate can ask it before
 * deciding to refuse. The query rides the dialer itself (`dialer.hasProvenVia`, attached by
 * lib/peer-path.js `install()`), the SAME seam `S._tunnelDialer` already is, so `setTunnelDialer(null)`
 * clears both. `false` whenever no path layer is installed, or the layer cannot answer.
 *
 * @param {string} origin `scheme://host[:port]`
 * @returns {boolean}
 */
function _hasTunnelPlanFor(origin) {
  const dialer = S._tunnelDialer;
  if (typeof dialer !== 'function' || typeof dialer.hasProvenVia !== 'function') return false;
  try {
    return dialer.hasProvenVia(origin) === true;
  } catch {
    return false; // expected: a path layer that throws on the query has no plan — refuse pre-wire
  }
}

function _failureRank(error, signal) {
  const code = String((error && error.code) || '');
  if (code === 'ABORT_ERR' || (error && error.name === 'AbortError')) return signal && signal.aborted ? 5 : 1;
  return S._FAILURE_RANK[code] || 1;
}

function _mostSpecificFailure(failures, signal) {
  let best = null;
  let bestRank = -1;
  for (const error of failures) {
    const rank = _failureRank(error, signal);
    if (rank > bestRank) {
      best = error;
      bestRank = rank;
    }
  }
  return best || transportError('machine_tls_handshake_timeout');
}

function _destroyQuietly(socket) {
  try {
    socket.destroy();
  } catch {
    /* expected: an attempt that never opened (or already closed) has nothing to destroy */
  }
}

/**
 * ONE pinned TLS attempt: `tls.connect` (directly, or over an already-open `duplex` — a tunnel stream),
 * hand the socket on ONLY once `secureConnect` proved the leaf, and destroy it first on a mismatch. The
 * SINGLE implementation of both paths, so the pin cannot drift between them.
 *
 * @param {{options: object, expected: {fingerprint: string, spki: string}, ceilingMs: number,
 *          ceilingCode: string, index: number, sockets: Set<object>, duplex?: object,
 *          onWin: Function, onFail: Function}} attempt
 */
function _startPinnedAttempt({ options, expected, ceilingMs, ceilingCode, index, sockets, duplex = null, onWin, onFail }) {
  let socket;
  try {
    socket = tls.connect({
      ...options,
      // A tunnel attempt dials the SAME TLS endpoint over the via's byte stream; servername and every
      // other option are the caller's, unchanged (the pin, not SNI, is the identity check).
      ...(duplex ? { socket: duplex } : {}),
      // The leaf is self-signed by construction: the TRUST STORE is not the subject, the
      // fingerprint/spki below is.
      rejectUnauthorized: false,
      checkServerIdentity: checkPinnedIdentity(expected),
    });
  } catch (error) {
    if (duplex) _destroyQuietly(duplex);
    onFail(error || transportError(S.PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH), index);
    return;
  }
  sockets.add(socket);
  // A peer that accepts the stream but never finishes the handshake must not hold this attempt open.
  // The caller's deadline reaches this dial too (`_pinnedFetch` hands the request's AbortSignal to
  // this factory, which spreads it into `tls.connect`, so an abort settles the dial at the caller's own
  // deadline); the ceiling below is what remains for a dial that brought NO signal, disarmed the moment
  // the fingerprint is proved. With a caller budget the ceiling is the half-budget
  // `machine_connect_deadline`; without one it stays the 10 s idle `machine_tls_handshake_timeout`.
  // The ceiling handler is a NAMED listener and is removed once the pin is proved, so a socket
  // that goes on to live in the keep-alive pool never fires a stale connect-phase destroy later.
  const onCeiling = () => socket.destroy(transportError(ceilingCode));
  socket.setTimeout(ceilingMs, onCeiling);
  socket.once('secureConnect', () => {
    socket.setTimeout(0, onCeiling);
    const peer = socket.getPeerCertificate(false);
    if (!_pinMatches(expected, peer)) {
      socket.destroy();
      // This is the site the pin is really enforced at (see the module header — a self-signed leaf
      // never reaches `checkServerIdentity`), so it is also the one that must report WHICH key the peer
      // presented. The object travels `finish(error)` -> `req.destroy(err)` -> the request's 'error'
      // event -> `_pinnedFetch`'s `fail(error)`, which rejects with it unchanged.
      onFail(transportError(S.PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH, _pinMismatchFields(peer)), index);
      return;
    }
    onWin(index, socket);
  });
  socket.once('error', (error) => onFail(error, index));
}

/**
 * Race the direct pinned attempt (ordinal 0) against the path layer's staggered tunnel attempts
 * (ordinals 1..n). The FIRST attempt whose pinned `secureConnect` passes wins: `finish(null, socket)`
 * once, every other live socket destroyed, and the winning ordinal handed back to the path layer
 * (`plan.record`) so the path table can name it. When every attempt failed, the most specific code wins
 * (pin mismatch > connect deadline > handshake timeout).
 */
function _racePinned(options, expected, ceilingMs, ceilingCode, plan, callback, viaCeilingMs = null) {
  const attempts = Array.isArray(plan.attempts) ? plan.attempts : [];
  const failures = [];
  const sockets = new Set();
  const signal = options ? options.signal : undefined;
  let settled = false;
  const withDirect = plan.omitDirect !== true; // direct failed within the probe period and a proven via exists
  let pending = (withDirect ? 1 : 0) + attempts.length;
  const finish = (error, socket) => {
    if (settled) return;
    settled = true;
    for (const candidate of sockets) {
      if (candidate !== socket) _destroyQuietly(candidate);
    }
    if (typeof plan.dispose === 'function') {
      try {
        plan.dispose();
      } catch {
        /* expected: a path layer that throws on dispose must not break a dial that already won */
      }
    }
    callback(error, socket);
  };
  const onWin = (index, socket) => {
    if (settled) {
      _destroyQuietly(socket);
      return;
    }
    if (typeof plan.record === 'function') {
      try {
        plan.record(index);
      } catch {
        /* expected: an unrecordable win is still a win — the dial must not fail on its bookkeeping */
      }
    }
    _noteSocketPath(socket, index, plan); // The [peer-request] line's `path=direct|tunnel`; the path its RTT samples key
    finish(null, socket);
  };
  const onFail = (error) => {
    if (settled) return;
    failures.push(error || transportError(ceilingCode));
    pending -= 1;
    // Every failure is kept until the last path is dead: the dial's verdict names the most specific one.
    if (pending <= 0) finish(_mostSpecificFailure(failures, signal));
  };
  // Ordinal 0: the direct dial — same options and pin check; its ceiling is the DIRECT estimate.
  if (withDirect) _startPinnedAttempt({
    options,
    expected,
    ceilingMs,
    ceilingCode,
    index: 0,
    sockets,
    onWin,
    onFail: (error) => {
      // The direct route is dead, so the next staggered attempt starts at once (peer-path remembers it).
      if (typeof plan.noteDirectFailed === 'function') {
        try {
          plan.noteDirectFailed(error);
        } catch {
          /* expected: a path layer that throws here never changes the direct failure it reports */
        }
      }
      onFail(error);
    },
  });
  attempts.forEach((attempt, i) => {
    Promise.resolve(attempt).then(
      (duplex) => {
        if (settled) {
          _destroyQuietly(duplex);
          return;
        }
        const viaPath = typeof plan.pathOf === 'function' ? plan.pathOf(i + 1) : ''; // A via attempt waits on ITS path's estimate
        _startPinnedAttempt({ options, expected, ceilingMs: viaPath && viaCeilingMs ? viaCeilingMs(viaPath) : ceilingMs, ceilingCode, index: i + 1, sockets, duplex, onWin, onFail });
      },
      (error) => onFail(error, i + 1),
    );
  });
  // NEVER the socket itself: node:http treats a returned socket as ready and would write the request
  // before `secureConnect` fired.
  return undefined;
}

/**
 * The connection factory behind every pinned dial: `tls.connect` the peer, and hand the socket to
 * the HTTP/WS layer ONLY once `secureConnect` has proved the leaf's identity — the SPKI when the pin
 * carries one, else the fingerprint. A mismatch destroys the socket and fails the dial with
 * `machine_tls_pin_mismatch`, so the request that would have carried a credential is never written
 * ("no HTTP request bytes are sent").
 *
 * `budgetMs`, when the caller's remaining budget is known, bounds the whole
 * connect phase (TCP connect + TLS handshake + pin check, up to `secureConnect`) instead of the fixed
 * 10 s idle ceiling. Expiry BEFORE `secureConnect` means not one request byte was written, so it fails
 * `machine_connect_deadline` — a PRE-WIRE refusal the peer lane may fall through. A dial with no budget
 * keeps the 10 s idle ceiling (`machine_tls_handshake_timeout`), exactly as before.
 *
 * With a path layer installed (`setTunnelDialer`) and a pinned origin known, the direct
 * attempt is RACED with the layer's tunnel attempts instead of being the only path; nothing else about
 * this factory changes, and with no dialer it is the code above verbatim.
 *
 * @param {{fingerprint: string, spki: string}|string} pin the row's pin for this origin
 * @param {number|null} [budgetMs] the caller's connect budget (`connectBudgetMs`), or null/absent
 * @param {string} [origin] the pinned dial's `scheme://host[:port]` — what a path layer looks up
 */
function _pinnedCreateConnection(pin, budgetMs = null, origin = '', idleCeilingMs = PIN_HANDSHAKE_TIMEOUT_MS, viaCeilingMs = null) {
  const hasBudget = typeof budgetMs === 'number' && Number.isFinite(budgetMs) && budgetMs > 0;
  // With no caller budget the idle ceiling is the box's handshake budget
  // (`pinHandshakeCeilingMs`), today's PIN_HANDSHAKE_TIMEOUT_MS when unmeasured or with the flag off.
  const idleCeiling = Number(idleCeilingMs) > 0 ? Number(idleCeilingMs) : PIN_HANDSHAKE_TIMEOUT_MS;
  const ceilingMs = hasBudget ? budgetMs : idleCeiling;
  const ceilingCode = hasBudget ? S.PEER_TRANSPORT_CODES.CONNECT_DEADLINE : 'machine_tls_handshake_timeout';
  const expected = _pinFields(pin);
  return function createPinnedConnection(options, rawCallback) {
    // The connect phase's wall time rides the won socket to the [peer-request] line.
    const connectStartedAt = Date.now();
    const callback = (error, socket) => {
      if (!error && socket) _noteSocketConnect(socket, Date.now() - connectStartedAt);
      rawCallback(error, socket);
    };
    // No installed path layer, or no origin to resolve a via row for ⇒ today's single pinned dial.
    let plan = null;
    if (S._tunnelDialer && origin) {
      try {
        // A DEMOTED origin never dials direct: the plan is built with the direct attempt omitted (the
        // same `omitDirect` a freshly failed direct path gets), so only the tunnel attempts race. The
        // fetch-level gate above already refused pre-wire when there was no plan to race; this makes a
        // plan that DOES exist tunnel-only.
        plan = S._tunnelDialer(origin, {
          signal: options && options.signal,
          budgetMs,
          omitDirect: !!(S.originStatus && S.originStatus.isOriginDemoted(origin)),
        });
      } catch {
        plan = null; // expected: a path layer that throws never breaks the direct dial it sits under
      }
    }
    if (plan && Array.isArray(plan.attempts) && plan.attempts.length > 0) {
      return _racePinned(options, expected, ceilingMs, ceilingCode, plan, callback, typeof viaCeilingMs === 'function' ? viaCeilingMs : null);
    }
    let settled = false;
    const finish = (error, socket) => {
      if (settled) return;
      settled = true;
      callback(error, socket);
    };
    _startPinnedAttempt({
      options,
      expected,
      ceilingMs,
      ceilingCode,
      index: 0,
      sockets: new Set(),
      onWin: (index, socket) => { _noteSocketPath(socket, index, null); finish(null, socket); },
      onFail: (error) => finish(error),
    });
    // NEVER the socket itself: node:http treats a returned socket as ready and would write the
    // request before `secureConnect` fired.
    return undefined;
  };
}

/**
 * The private-LAN test, with the TEST SEAM the suite needs: a case that must exercise the LAN
 * branch without dialling an address off this host passes its own predicate (`isLanHost`). In
 * production nothing passes one, so the rule is always `isPrivateLanHost` itself.
 */
function _isLanDial(hostname, isLanHost) {
  if (typeof isLanHost === 'function') return isLanHost(hostname) === true;
  return isPrivateLanHost(hostname);
}

/**
 * The TLS options for one PINNED dial to `url` — `{}` for a url that is not a private LAN
 * address (nothing here is this module's business), the pinned options for an `https:`/`wss:` one,
 * and a throw of `machine_tls_pin_missing` when a private LAN url carries no pin.
 *
 * One builder, three consumers (`peerFetch`, `peerWsOptions`, lib/owner-machine-channel.js), so no
 * dial surface can drift on what "pinned" means.
 *
 * @param {string} url the dial url (its origin is what the pin is looked up by)
 * @param {object|null} row the machine row carrying `lanTls`
 * @param {{isLanHost?: Function, remainingMs?: number}} [options] `isLanHost` is a TEST seam (see
 *   _isLanDial); `remainingMs` is the caller's remaining budget, which bounds the pinned connect phase
 *   (`connectBudgetMs`) — absent ⇒ the fixed 10 s idle ceiling.
 */
function pinnedDialOptions(url, row, { isLanHost = null, remainingMs = null } = {}) {
  const parsed = _parse(url);
  if (!parsed || !_isLanDial(parsed.hostname, isLanHost)) return {};
  const pin = pinFor(url, row);
  if (!pin) throw transportError(S.PEER_TRANSPORT_CODES.TLS_PIN_MISSING);
  // The same scoping answers the row's optional SPKI pin, threaded beside the fingerprint so both
  // enforcement sites accept the key (and fall back to the fingerprint when the row carries none).
  const identity = { fingerprint: pin, spki: spkiPinFor(url, row) };
  // The caller's remaining budget bounds the pinned connect phase (`connectBudgetMs`).
  // Low-connectivity: each attempt's ceiling follows ITS path's RTO (floor 10 s).
  const ceilingOn = (path) => (remainingMs === null || remainingMs === undefined ? pinHandshakeCeilingMs(row, path) : connectBudgetMs(remainingMs, pinHandshakeCeilingMs(row, path)));
  const handshakeCeilingMs = pinHandshakeCeilingMs(row, 'direct');
  const budgetMs = remainingMs === null || remainingMs === undefined ? null : connectBudgetMs(remainingMs, handshakeCeilingMs);
  return {
    rejectUnauthorized: false,
    checkServerIdentity: checkPinnedIdentity(identity),
    // The dial's own ORIGIN rides beside the pin, so the installed path layer can resolve
    // the row that owns this LAN address and race its tunnel attempts under the very same pin check.
    createConnection: _pinnedCreateConnection(identity, budgetMs, _originOf(url), handshakeCeilingMs, ceilingOn),
  };
}

/**
 * The fetch-like `Response` a pinned dial resolves with — exactly the surface the call sites use,
 * PLUS the streaming `body` adds: a web `ReadableStream` the stream forwarder can hand to
 * `Readable.fromWeb` (lib/peer-stream-forward.js). A stream is single-use, exactly as it is for
 * WHATWG fetch, so `body` and `text`/`json`/`arrayBuffer` are alternatives, never both on one
 * response; `text`/`json`/`arrayBuffer` are untouched when `body` was never read.
 */
function _fetchLikeResponse(res, usage = null, { prebuffer = false } = {}) {
  const status = Number(res.statusCode) || 0;
  // Raw `https.request` hands the caller the coded bytes; global fetch does not. When the peer
  // listener gzips its JSON (a dial now advertises `Accept-Encoding: gzip`), decode through the ONE
  // shared helper — its decoded-size cap guards a zlib bomb. An uncoded response is untouched.
  const coded = isGzipCoded(res.headers);
  const source = coded ? decodeGzipReadable(res) : res;
  let body = null;
  let bodyStream = null;
  // The socket the answer arrived on, held from the start: a keep-alive response's `res.socket` is
  // released back to the pool once the body ends, but the leaf it proved is still this response's.
  const answeredOn = res.socket;
  // A body nobody started to read pins its keep-alive socket; the idle guard in _pinnedFetch
  // frees exactly those (`usage.consumed` false), never a body a consumer is streaming.
  const markConsumed = () => { if (usage) usage.consumed = true; };
  const read = () => {
    markConsumed();
    if (body) return body;
    body = new Promise((resolve, reject) => {
      const chunks = [];
      source.on('data', (chunk) => chunks.push(chunk));
      source.on('end', () => resolve(Buffer.concat(chunks)));
      source.on('error', reject);
    });
    body.catch(() => { /* expected: the rejection is re-read by whichever reader awaits `body` */ });
    return body;
  };
  // A SMALL keep-alive answer is read off the socket at once, so a caller that never reads it
  // (`if (!res.ok) return …`) cannot pin one of the origin's few pooled sockets (the body is buffered,
  // never dropped — every reader below still gets it).
  if (prebuffer) read();
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(res.statusMessage || ''),
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        // The caller reads DECODED bytes, so a coded response must not echo the coded
        // `content-encoding` or its (coded) `content-length`.
        if (coded && (key === 'content-encoding' || key === 'content-length')) return null;
        const value = res.headers[key];
        if (value === undefined || value === null) return null;
        return Array.isArray(value) ? value.join(', ') : String(value);
      },
    },
    // The leaf the pinned handshake PROVED, read off the response's TLS socket — the
    // `{raw, fingerprint256}` a caller proves-and-records with (`presentedSpki` + the fingerprint).
    // null for a caller's own transport (a platform `fetch` response carries no local socket), which
    // simply has no leaf to name.
    get peerCertificate() {
      const socket = answeredOn || res.socket;
      return socket && typeof socket.getPeerCertificate === 'function' ? socket.getPeerCertificate(false) : null;
    },
    // Created ONCE — a second read of `body` is the same stream (a response body is single-use,
    // and an adapter built twice would fight over the IncomingMessage).
    get body() {
      markConsumed();
      if (bodyStream === null) bodyStream = body ? _webStreamOf(body) : S.Readable.toWeb(source);
      return bodyStream;
    },
    text: () => read().then((buffer) => buffer.toString('utf8')),
    json: () => read().then((buffer) => JSON.parse(buffer.toString('utf8'))),
    arrayBuffer: () => read().then((buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)),
  };
}

/** A web ReadableStream over an already-buffering body (the prebuffered keep-alive answer). */
function _webStreamOf(bufferPromise) {
  return new ReadableStream({
    async pull(controller) {
      try {
        const buffer = await bufferPromise;
        if (buffer && buffer.length) controller.enqueue(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
        controller.close();
      } catch (error) {
        controller.error(error); // REPORT: the reader sees the transport failure, exactly as a live stream would
      }
    },
  });
}

/**
 * Is this body a web `ReadableStream` (the shape the stream forwarder sends with `duplex:'half'`)?
 * Duck-typed on `getReader`, which is the one method `Readable.fromWeb` needs and no other body shape
 * this module accepts (Buffer/string/Uint8Array/Node Readable) has.
 */
function _isWebStreamBody(body) {
  return !!body && typeof body === 'object' && typeof body.getReader === 'function' && typeof S.Readable.fromWeb === 'function';
}

/**
 * The direct agent for a PINNED dial, made PIN-SAFE. An `http(s).Agent`
 * prefers its OWN `createConnection` over `options.createConnection` (MEASURED on node v25; the
 * sibling measurement is lib/reach-dialer.js), and the pin LIVES in the latter — while the pinned
 * options set `rejectUnauthorized:false`, under which a self-signed leaf never reaches
 * `checkServerIdentity`. So spreading the agent beside the pin silently DISABLES it and accepts any
 * leaf. The agent is therefore handed the pin factory as its own connection, so the pin still runs.
 */
function _pinnedDirectAgent(dialOptions) {
  const agent = S.directAgent('https:', dialOptions);
  if (dialOptions && typeof dialOptions.createConnection === 'function') {
    agent.createConnection = dialOptions.createConnection;
  }
  return agent;
} // pinned TLS socket -> connect-phase ms (consumed by the first request)

function _noteSocketPath(socket, index, plan) {
  try {
    if (socket && typeof socket === 'object') S._socketPath.set(socket, Number(index) > 0 ? 'tunnel' : 'direct');
    S.lqWiring.notePinnedSocketPath(socket, Number(index) > 0 ? (plan && typeof plan.pathOf === 'function' ? plan.pathOf(index) : '') : 'direct');
  } catch {
    /* expected: a non-object socket stand-in (a test double) simply carries no path */
  }
}

function _noteSocketConnect(socket, ms) {
  try {
    if (socket && typeof socket === 'object') S._socketConnectMs.set(socket, Math.max(0, Math.round(Number(ms) || 0)));
  } catch {
    /* expected: a non-object socket stand-in (a test double) simply carries no timing */
  }
}

/** `init.purpose` folded to ≤ 40 chars of [a-z0-9:-] ('unspecified' when absent). */
function _purposeOf(init) {
  const raw = String((init && init.purpose) || '').toLowerCase().replace(/[^a-z0-9:-]+/g, '-').replace(/^-+|-+$/g, '');
  return raw ? raw.slice(0, PURPOSE_MAX) : 'unspecified';
}

/** Test seam: capture the [peer-request] lines. A non-function restores console.log. */
function _setPeerRequestLogForTests(fn) {
  S._peerRequestLog = typeof fn === 'function' ? fn : (line) => console.log(line);
}

function _bodyByteLength(source) {
  if (source === undefined || source === null) return 0;
  if (typeof source === 'string') return Buffer.byteLength(source);
  if (Buffer.isBuffer(source) || ArrayBuffer.isView(source)) return source.byteLength;
  if (source instanceof ArrayBuffer) return source.byteLength;
  return 0;
} // `${origin}|${fingerprint}|${spki}` -> https.Agent (Map order = recency)

// Build the relay-traffic counter over THIS part's own url/host/body rules —
// `_parse`, `_isLanDial`, `_purposeOf`, `_bodyByteLength`, `_isWebStreamBody`. They are function
// declarations, so every one is already initialised by the time this top-level statement runs.
const relayCount = createRelayCounter({
  parseUrl: _parse,
  isLanDial: _isLanDial,
  purposeOf: _purposeOf,
  bodyByteLength: _bodyByteLength,
  isWebStreamBody: _isWebStreamBody,
});

/** `CTM_PEER_KEEPALIVE` — default ON; '0' restores one pinned connection per request. */
function keepAliveEnabled() {
  return S.peerKeepAliveEnabled();
}

function _destroyAgentQuietly(agent) {
  try {
    agent.destroy();
  } catch {
    /* expected: an agent that is already destroyed has nothing left to close */
  }
}

/**
 * The pooled agent for one pinned origin, keyed by `${origin}|${pin}`. Its `createConnection`
 * is the pin factory — the per-request one `_pinnedFetch` hands it through the request options (so the
 * caller's connect budget and abort signal still bound a NEW socket), else the factory of the dial
 * that created the agent. A socket that fails the pin is destroyed inside the factory and never
 * reaches the free list. A different pin for the same origin destroys the old agent first (a pin
 * change is a new key and a new agent).
 *
 * @param {string} origin  `scheme://host:port` (`_originOf`)
 * @param {{fingerprint: string, spki: string}|string} pin
 * @param {object} dialOptions  `pinnedDialOptions` (its `createConnection` is the fallback factory)
 * @returns {import('https').Agent}
 */
function pinnedKeepAliveAgent(origin, pin, dialOptions) {
  const key = String(origin || '').toLowerCase();
  const fields = _pinFields(pin);
  const agentKey = `${key}|${fields.fingerprint}|${fields.spki}`;
  const existing = S._keepAliveAgents.get(agentKey);
  if (existing) {
    S._keepAliveAgents.delete(agentKey); // recency: touched entries move to the end
    S._keepAliveAgents.set(agentKey, existing);
    return existing;
  }
  // A pooled socket proved under an OLD pin must never serve a request under the new one.
  for (const [candidateKey, candidate] of [...S._keepAliveAgents]) {
    if (candidateKey.startsWith(`${key}|`)) {
      S._keepAliveAgents.delete(candidateKey);
      _destroyAgentQuietly(candidate);
    }
  }
  const agent = S.directAgent('https:', {
    keepAlive: true,
    keepAliveMsecs: PEER_KEEPALIVE_TCP_MS,
    maxSockets: PEER_KEEPALIVE_MAX_SOCKETS,
    maxFreeSockets: PEER_KEEPALIVE_MAX_FREE_SOCKETS,
    timeout: PEER_KEEPALIVE_IDLE_MS,
    scheduling: 'lifo',
  });
  const fallbackFactory = dialOptions && typeof dialOptions.createConnection === 'function' ? dialOptions.createConnection : null;
  agent.createConnection = function createPooledPinnedConnection(options, callback) {
    const factory = options && typeof options[KEEPALIVE_FACTORY_OPTION] === 'function' ? options[KEEPALIVE_FACTORY_OPTION] : fallbackFactory;
    if (typeof factory !== 'function') {
      callback(transportError(S.PEER_TRANSPORT_CODES.TLS_PIN_MISSING));
      return undefined;
    }
    // For a POOLED socket: the caller's signal must abort THIS handshake, but a pooled socket
    // outlives the request that opened it — so the factory gets a private signal that follows the
    // caller's only until the connect phase settles (a later abort can never kill a reused socket).
    const callerSignal = options ? options[KEEPALIVE_SIGNAL_OPTION] : null;
    const connectOptions = { ...options };
    delete connectOptions[KEEPALIVE_FACTORY_OPTION];
    delete connectOptions[KEEPALIVE_SIGNAL_OPTION];
    delete connectOptions.signal;
    let detach = () => {};
    if (callerSignal && callerSignal.aborted) {
      // An already-aborted caller never opens a socket at all: handing a pre-aborted signal to
      // `tls.connect` while the agent is still assigning the request crashed the pinned Node natively
      // (MEASURED: `StreamBase::CallJSOnreadMethod` assertion), and there is nothing to dial anyway.
      const reason = callerSignal.reason instanceof Error
        ? callerSignal.reason
        : Object.assign(new Error('peer_request_aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      process.nextTick(callback, reason);
      return undefined;
    }
    if (callerSignal && typeof callerSignal.addEventListener === 'function') {
      const linked = new AbortController();
      const follow = () => linked.abort(callerSignal.reason);
      callerSignal.addEventListener('abort', follow, { once: true });
      detach = () => callerSignal.removeEventListener('abort', follow);
      connectOptions.signal = linked.signal;
    }
    return factory(connectOptions, (error, socket) => {
      detach();
      callback(error, socket);
    });
  };
  S._keepAliveAgents.set(agentKey, agent);
  while (S._keepAliveAgents.size > PEER_KEEPALIVE_MAX_AGENTS) {
    const [oldestKey, oldest] = S._keepAliveAgents.entries().next().value;
    S._keepAliveAgents.delete(oldestKey);
    _destroyAgentQuietly(oldest);
  }
  return agent;
}

/**
 * Drop and destroy every keep-alive agent for `origin` (pin rotation, machine removal,
 * unpair). Accepts an origin or any url of it. Returns how many agents were destroyed.
 *
 * @param {string} origin
 * @returns {number}
 */
function dropPinnedAgents(origin) {
  const key = _originOf(origin) || String(origin || '').toLowerCase();
  if (!key) return 0;
  let dropped = 0;
  for (const [candidateKey, candidate] of [...S._keepAliveAgents]) {
    if (candidateKey.startsWith(`${key}|`)) {
      S._keepAliveAgents.delete(candidateKey);
      _destroyAgentQuietly(candidate);
      dropped += 1;
    }
  }
  return dropped;
}

/** Drop the agents of every pinned LAN url a machine row advertises (`row.lanTls.urls`). */
function dropPinnedAgentsForRow(row) {
  const block = row && typeof row === 'object' ? row.lanTls : null;
  const urls = block && typeof block === 'object' && Array.isArray(block.urls) ? block.urls : [];
  let dropped = 0;
  for (const url of urls) dropped += dropPinnedAgents(url);
  return dropped;
}

/** Tests only: the live agent for (origin, pin), or null — read without creating one. */
function _keepAliveAgentForTests(origin, pin) {
  const fields = _pinFields(pin);
  return S._keepAliveAgents.get(`${String(origin || '').toLowerCase()}|${fields.fingerprint}|${fields.spki}`) || null;
}

/** Tests only: destroy every keep-alive agent. */
function _resetKeepAliveForTests() {
  for (const agent of S._keepAliveAgents.values()) _destroyAgentQuietly(agent);
  S._keepAliveAgents.clear();
}

/**
 * One pinned request over `node:https`. With keep-alive ON and `init.reuse !==
 * false`, the request rides the (origin, pin) keep-alive agent; otherwise it opens its own socket via
 * `createConnection` and is never pooled (today's behaviour). Either way exactly one
 * `[peer-request]` line is written when the response ends or the request fails.
 *
 * @param {string} url
 * @param {object} init  fetch init: method/headers/body/signal, plus `purpose` and `reuse`
 * @param {object} dialOptions  `pinnedDialOptions(url, row)`
 * @param {{fingerprint: string, spki: string}|null} [pinIdentity]  the pin the agent is keyed by
 * @param {string} [rowId]: the row's instanceId (`id=-` when absent); `path=none` until a socket wins
 */
function _pinnedFetch(url, init, dialOptions, pinIdentity = null, rowId = '') {
  return new Promise((resolve, reject) => {
    const method = String((init && init.method) || 'GET').toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const body = init ? init.body : undefined;
    const signal = init ? init.signal : undefined;
    const origin = _originOf(url);
    // The request line's facts. Only the ORIGIN is ever logged — the path and query may carry
    // tokens, so the url itself never reaches the line.
    const startedAt = Date.now();
    const stats = { path: 'none', reused: false, queueMs: 0, connectMs: 0, ttfbMs: -1, bytesOut: 0, bytesIn: 0 };
    let logged = false;
    const writeLine = (statusText) => {
      if (logged) return;
      logged = true;
      const purpose = _purposeOf(init); // the folded purpose; also the ledger's `stream` key
      try {
        S._peerRequestLog(`[peer-request] origin=${origin || 'unknown'} id=${rowId || '-'} purpose=${purpose} method=${method}`
          + ` path=${stats.path} reused=${stats.reused ? 1 : 0} queueMs=${stats.queueMs} connectMs=${stats.connectMs}`
          + ` ttfbMs=${stats.ttfbMs < 0 ? 0 : stats.ttfbMs} totalMs=${Date.now() - startedAt}`
          + ` bytesOut=${stats.bytesOut} bytesIn=${stats.bytesIn} status=${statusText}`);
      } catch {
        /* expected: a logging fault must never fail the request it describes */
      }
      // The SAME bytes the line reports, keyed by (hourUtc, peerId=`id`, stream=purpose,
      // direction). One dial is one exchange, so each direction carries count 1. `noteBytes` is
      // synchronous and never throws — this is diagnostics beside the log, not a second request.
      // This branch IS the pinned private-LAN dial, so both directions travel `via:'lan'`.
      try {
        noteBytes({ peerId: rowId || '-', stream: purpose, direction: 'in', bytes: stats.bytesIn, via: 'lan' });
        noteBytes({ peerId: rowId || '-', stream: purpose, direction: 'out', bytes: stats.bytesOut, via: 'lan' });
      } catch {
        /* expected: accounting is diagnostics and must never block or fail the dial it describes */
      }
    };
    const errorStatus = S.peerErrorStatus; // lib/peer-request-status.js
    // The per-origin demotion store (lib/peer-request-status.js). Read BEFORE any socket work, so a
    // request whose only candidate is a demoted origin fails fast (`machine_origin_demoted`) instead of
    // spending its connect deadline again — pool-config and credential sync are no longer held up by a
    // member whose LAN origin is dead. A genuine unreachable failure demotes (in `fail`); a completed
    // handshake + response clears (in the response handler) — never a bare TCP connect.
    let settled = false;
    let detach = () => {}; // the abort listener is released on EVERY exit, so a reused signal cannot pile up
    const fail = (error) => {
      if (settled) return;
      settled = true;
      detach();
      if (originStatus.isUnreachableError(error)) originStatus.demoteOrigin(origin, { code: (error && error.code) || '' });
      writeLine(errorStatus(error));
      // An abort that reached the handshake arrives as its own AbortError, but the caller's
      // TIMEOUT is what its sites match on (`lib/machine-registry/parts/01-probe-agent.js` and every
      // other peer leg quote the reason they aborted with) — the same contract the
      // `req.destroy(signal.reason)` path below has. A reason that is not an Error keeps the
      // transport error it came with.
      if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR') && signal && signal.reason instanceof Error) {
        reject(signal.reason);
        return;
      }
      reject(error);
    };
    // A demoted origin loses its DIRECT candidate — it is never vetoed outright. Refuse pre-wire ONLY
    // when the path layer has no tunnel plan with a proven via to race; otherwise the request proceeds
    // with the direct attempt omitted and only the tunnel attempts racing (RFC 8305 section 5: a failed
    // candidate must not veto the rest of the race — the missing behaviour this gate used to skip).
    // `fail` stays the no-plan answer: one `[peer-request]` line, `machine_origin_demoted`, no wire, no
    // 3 s wait. The demotion window, its storm protection and its clearing are unchanged.
    if (originStatus.isOriginDemoted(origin) && !_hasTunnelPlanFor(origin)) {
      fail(transportError(S.PEER_TRANSPORT_CODES.ORIGIN_DEMOTED, { origin }));
      return;
    }
    // Pooled unless the flag is off, the caller asked for a fresh connection, or there is
    // no pin to key the agent by.
    const pooled = keepAliveEnabled() && !(init && init.reuse === false) && !!pinIdentity && !!origin
      && dialOptions && typeof dialOptions.createConnection === 'function';
    const usage = { consumed: false };
    let req;
    try {
      // node:http DELETES `signal` from the options before it calls a custom `createConnection`
      // (internal/_http_client.js), and `ClientRequest.destroy(err)` only stores the error until a
      // socket is assigned — so without the wrapper below the pinned handshake outlives its caller's
      // abort and settles at PIN_HANDSHAKE_TIMEOUT_MS instead. `createPinnedConnection` spreads the
      // options it is given into `tls.connect`, whose own `signal` support aborts the handshake at the
      // caller's deadline with an AbortError, which `fail` maps back to `signal.reason`.
      const connect = dialOptions && dialOptions.createConnection;
      let requestOptions;
      if (pooled) {
        // The agent's `createConnection` is the pin factory. The per-request factory (it carries
        // this caller's connect budget) and the caller's signal ride the request options to it; the
        // factory is NOT passed as `createConnection` itself.
        const { createConnection: _omit, ...tlsOptions } = dialOptions;
        requestOptions = {
          ...tlsOptions,
          agent: pinnedKeepAliveAgent(origin, pinIdentity, dialOptions),
          [KEEPALIVE_FACTORY_OPTION]: connect,
          ...(signal ? { [KEEPALIVE_SIGNAL_OPTION]: signal } : {}),
        };
      } else {
        const opts = signal && typeof connect === 'function'
          ? { ...dialOptions, createConnection: (options, callback) => connect({ ...options, signal }, callback) }
          : dialOptions;
        requestOptions = {
          ...opts,
          // A dial with no pin rides the default agent, which the env proxy
          // WOULD hairpin. While a proxy is active, pin it direct with `proxyEnv: {}`, carrying
          // the same dial options. No active proxy ⇒ the option is absent and the default agent is used.
          // A PINNED dial's agent is handed the pin factory as its own connection, so the
          // pin still runs — an agent spread beside `createConnection` would silently disable it.
          ...(S.egressProxyActive() ? { agent: _pinnedDirectAgent(opts) } : {}),
        };
      }
      req = https.request(url, {
        method,
        headers: (init && init.headers) || {},
        ...requestOptions,
      }, (res) => {
        stats.ttfbMs = Date.now() - startedAt;
        // Count response body bytes WITHOUT consuming them — the parser hands every body chunk
        // to `push`, so wrapping it on this one message counts what arrived whether or not (or however)
        // the caller reads it.
        try {
          const push = res.push;
          res.push = function countedPush(chunk, encoding) {
            if (chunk && typeof chunk.length === 'number') stats.bytesIn += chunk.length;
            return push.call(this, chunk, encoding);
          };
        } catch {
          /* expected: a message whose push cannot be wrapped simply reports bytesIn=0 */
        }
        const status = String(Number(res.statusCode) || 0);
        res.once('end', () => writeLine(status));
        res.once('close', () => writeLine(res.complete ? status : 'err:closed'));
        if (settled) {
          res.resume(); // expected: the dial already failed — the body is drained, never parsed
          return;
        }
        settled = true;
        detach();
        // A response means the pinned handshake COMPLETED and the peer answered — the one success
        // signal (a TCP connect alone proved nothing). Release any demotion this origin was under.
        originStatus.clearOrigin(origin);
        // A pooled answer whose declared body is small is buffered at once (see _fetchLikeResponse).
        const declared = Number(res.headers['content-length']);
        const prebuffer = pooled && method !== 'HEAD' && Number.isFinite(declared) && declared >= 0 && declared <= S.KEEPALIVE_PREBUFFER_MAX_BYTES;
        resolve(_fetchLikeResponse(res, usage, { prebuffer }));
        if (pooled && !prebuffer && method !== 'HEAD') {
          const release = setTimeout(() => { if (!usage.consumed) req.destroy(); }, KEEPALIVE_UNREAD_BODY_RELEASE_MS); /* deadline-exempt: frees an unread pooled socket, not a request deadline */
          if (typeof release.unref === 'function') release.unref();
          const clear = () => clearTimeout(release);
          res.once('end', clear); res.once('close', clear);
        }
      });
    } catch (error) {
      fail(error);
      return;
    }
    req.once('socket', (socket) => {
      stats.reused = req.reusedSocket === true;
      stats.path = (socket && S._socketPath.get(socket)) || 'direct';
      if (!stats.reused && socket) {
        stats.connectMs = S._socketConnectMs.get(socket) || 0;
        S._socketConnectMs.delete(socket);
      }
      stats.queueMs = Math.max(0, Date.now() - startedAt - stats.connectMs);
    });
    if (pooled) {
      // A pooled socket idle for PEER_KEEPALIVE_IDLE_MS while its response body was handed to a
      // caller that never started reading it would hold one of the origin's sockets for ever (the
      // agent only reaps FREE sockets). Free exactly that request; a body being read, or a response
      // still owed, is never touched (long-running ops keep their own deadlines).
      req.on('timeout', () => {
        if (settled && !usage.consumed) req.destroy();
      });
    }
    if (signal) {
      // The sites' timeout IS an AbortSignal (an unref'd timer calls `abort()`), so honouring the
      // signal is what keeps a hung pinned dial on the same deadline every other leg has.
      const abort = () => {
        req.destroy(signal.reason instanceof Error ? signal.reason : transportError('peer_request_aborted'));
      };
      if (signal.aborted) abort();
      else {
        signal.addEventListener('abort', abort, { once: true });
        detach = () => signal.removeEventListener('abort', abort);
      }
    }
    req.on('error', (error) => {
      if (settled) writeLine(errorStatus(error)); // a failure after the headers still ends the line once
      fail(error);
    });
    // A body that is a STREAM is piped through, not buffered. A web ReadableStream (the stream
    // forwarder's `duplex:'half'` request body) is adapted with Readable.fromWeb; a Node Readable is
    // piped as-is. `duplex` is a fetch-only option and is NEVER handed to node:https — only the
    // `method`/`headers`/dialOptions above reach it. Everything else keeps the buffered write. A
    // source that errors mid-pipe destroys the request, so the dial fails through the same `fail`.
    const source = hasBody && _isWebStreamBody(body) ? S.Readable.fromWeb(body) : body;
    if (hasBody && source !== undefined && source !== null && typeof source.pipe === 'function') {
      source.on('error', (error) => req.destroy(error));
      source.on('data', (chunk) => { stats.bytesOut += chunk && typeof chunk.length === 'number' ? chunk.length : 0; });
      source.pipe(req);
    } else if (hasBody && source !== undefined && source !== null) {
      stats.bytesOut = _bodyByteLength(source);
      req.write(source);
      req.end();
    } else {
      req.end();
    }
  });
}

/**
 * Dial `url` through the peer transport.
 *
 *   `https:` + private LAN host → the row's pin decides: `machine_tls_pin_missing` when the row
 *      pins nothing for this origin (never dialled), else the request goes out with the fingerprint
 *      verified during the handshake.
 *   `http:` + private LAN host + a peer credential in `init.headers` → `machine_plaintext_refused`
 *      before anything connects.
 *   everything else → `fetchImpl(url, init)`, byte-for-byte the caller's own transport.
 *
 * @param {string} url
 * @param {object} [init] the fetch init (method/headers/body/signal are the ones honoured here)
 * @param {{row?: object|null, fetchImpl?: Function, isLanHost?: Function, remainingMs?: number}} [options]
 *   `remainingMs` is the caller's remaining budget: it bounds the pinned connect phase.
 */
function peerFetch(url, init = {}, options = {}) {
  // A caller that sets `revalidate: true` asks with the validator it
  // last saw for this (peer, method, path+query); a 304 comes back as the held 200. Absent (every
  // pre-revalidation caller), the dial is byte-for-byte as before.
  if (init && init.revalidate === true) return _revalidatingPeerFetch(url, init, options);
  return _peerFetchOnce(url, init, options);
}

// Module-level so a probe keeps each box's last manifest between its polls (the point of the cache).
const peerRevalidateCache = createRevalidatingCache();

/** The revalidating wrapper over `_peerFetchOnce` — ask with the held tag, fold the 304. */
function _revalidatingPeerFetch(url, init, options) {
  const parsed = _parse(url);
  const row = options && options.row;
  const instanceId = row && typeof row === 'object' ? (row.instanceId || row.instance_id || '') : '';
  const cacheKey = peerRevalidateCache.key(
    instanceId || (parsed && parsed.host) || '',
    (init && init.method) || 'GET',
    parsed ? parsed.pathname : String(url || ''),
    parsed ? parsed.search : '',
  );
  const { revalidate, ...rest } = init;
  const validator = peerRevalidateCache.validatorFor(cacheKey);
  const dialInit = validator
    ? { ...rest, headers: { ...(rest.headers || {}), 'If-None-Match': validator } }
    : rest;
  return Promise.resolve()
    .then(() => _peerFetchOnce(url, dialInit, options))
    .then((response) => peerRevalidateCache.settle(cacheKey, response));
}

function _peerFetchOnce(url, init = {}, { row = null, fetchImpl = null, isLanHost = null, remainingMs = null } = {}) {
  const dialInit = require('../../peer-sign').signPeerDialInit(url, init); // sign a pool-bearer dial
  const parsed = _parse(url);
  if (parsed && parsed.protocol === 'https:' && _isLanDial(parsed.hostname, isLanHost)) {
    let dialOptions;
    try {
      dialOptions = pinnedDialOptions(url, row, { isLanHost, remainingMs });
    } catch (error) {
      return Promise.reject(error);
    }
    // The keep-alive agent is keyed by the SAME pin the dial verifies.
    const rowId = row && typeof row === 'object' ? (row.instanceId || row.instance_id || '') : '';
    return _pinnedFetch(url, dialInit, dialOptions, { fingerprint: pinFor(url, row), spki: spkiPinFor(url, row) }, rowId);
  }
  if (parsed && parsed.protocol === 'http:' && _isLanDial(parsed.hostname, isLanHost) && carriesPeerCredential(dialInit && dialInit.headers)) {
    return Promise.reject(transportError(S.PEER_TRANSPORT_CODES.PLAINTEXT_REFUSED));
  }
  const fetchFn = fetchImpl || globalThis.fetch;
  // The fallback dial is the one that actually crosses the relay
  // (a relay origin, or any origin no pin covers). Count its request bytes now, and its response bytes
  // through a pass-through, tagged with HOW it travelled (`via`) and WHY (`stream` = the dial purpose).
  const dialCtx = relayCount.dialNoteContext(url, dialInit, { row, isLanHost });
  // A RELAY leg asks the byte budget BEFORE `fetchFn` is called, and a
  // refusal makes NO dial at all. A `lan`/`direct` leg gets `null` and never consults the budget
  // (lib/peer-relay-count.js `admitRelayDial`). The reservation is released the moment the request
  // body is noted below, so the in-flight credit only covers the window before the bytes are counted.
  const admission = relayCount.admitRelayDial(dialCtx, { host: parsed ? parsed.host : '', bodyBytes: relayCount.requestBodyBytes(dialInit) });
  if (admission && admission.ok === false) {
    return Promise.reject(transportError('relay_policy_refused', { feature: admission.feature, reason: admission.reason }));
  }
  const countedInit = relayCount.withCountedRequestBody(dialInit, dialCtx);
  if (admission && typeof admission.release === 'function') admission.release();
  let result;
  try {
    result = fetchFn(url, countedInit);
  } catch (error) {
    return Promise.reject(error); // a fetch implementation that throws synchronously is a rejection here
  }
  return Promise.resolve(result).then((response) => relayCount.withCountedResponseBody(response, dialCtx));
}

/**
 * For the WebSocket lanes: the TLS options a `wss:` dial to a private LAN host must
 * carry (the same pinned options as `peerFetch`; no pin ⇒ `machine_tls_pin_missing`), and a refusal
 * for a `ws:` dial to one — the ws lanes are peer lanes, so the dial always presents a credential
 * (`preparePeerDial` refuses an uncredentialed dial before it gets here), which is exactly the dial
 * that the plaintext rule refuses. Every other url — including every `<name>.localhost` row and every
 * tailnet/public origin — gets `{}`, so no existing dial changes shape.
 *
 * @returns {object} options to spread into the WebSocket constructor
 */
function peerWsOptions(url, row, { isLanHost = null, remainingMs = null } = {}) {
  const parsed = _parse(url);
  if (!parsed || !_isLanDial(parsed.hostname, isLanHost)) return {};
  if (parsed.protocol === 'ws:') throw transportError(S.PEER_TRANSPORT_CODES.PLAINTEXT_REFUSED);
  if (parsed.protocol !== 'wss:') return {};
  return pinnedDialOptions(url, row, { isLanHost, remainingMs });
}

/**
 * `peerWsOptions` plus the opening-handshake deadline EVERY peer WebSocket dial must
 * carry. The pin options are spread LAST, so a pinned private-LAN dial keeps
 * `createConnection`/`checkServerIdentity` and still gains the deadline, and `peerWsOptions`' own
 * refusal (a plaintext `ws:` dial to a private LAN host ⇒ `machine_plaintext_refused`) propagates
 * unchanged. `handshakeMs` (a positive number) is the caller/test override —
 * `deps.peerDialHandshakeMs`.
 *
 * @param {string} url the dial url
 * @param {object|null} row the machine row carrying `lanTls`
 * @param {number} [handshakeMs] the opening-handshake deadline; a positive number wins over the default
 * @param {number} [remainingMs] the caller's remaining budget, which bounds the pinned connect phase
 * @returns {object} options to spread into the WebSocket constructor
 */
function boundedPeerWsOptions(url, row, handshakeMs, remainingMs = null) {
  // Low-connectivity: the default follows the box's RTO (floor 10 s, 5 RTO, cap 30 s); an explicit `handshakeMs`
  // wins. Per box, not per path — ws arms it only once the race hands over the WON socket, whose path is not known here.
  const rowId = row && typeof row === 'object' ? (row.instanceId || row.instance_id || '') : '';
  return {
    handshakeTimeout: typeof handshakeMs === 'number' && handshakeMs > 0
      ? handshakeMs
      : S.lqWiring.linkBudgetMs(rowId, PEER_DIAL_HANDSHAKE_MS, S.PIN_HANDSHAKE_BUDGET),
    ...peerWsOptions(url, row, { remainingMs }),
  };
}

/**
 * Dial a private-LAN box's LAN identity-proof route and bring back the proof
 * plus the SPKI the box REALLY presented.
 *
 * ONE `https` connection to `<origin>/api/machine-pairing/lan-key-proof`, `rejectUnauthorized:false` —
 * the pin is proven by the PROOF's signature, never by this dial's trust store, so the capture is
 * deliberately unauthenticated. The request carries ONLY `content-type`; any `authorization` or
 * sync-peer header is refused `machine_tls_capture_credential_refused` before anything connects (a
 * proof is public — it must never ride a credentialed dial). Only private-LAN `https:` origins are
 * dialled; anything else is refused `machine_tls_capture_not_lan`. `timeoutMs` and `signal` bound the
 * handshake (the same `createConnection` technique `_pinnedFetch` uses).
 *
 * @param {string} url the box's LAN origin (`https://<ipv4>:<port>`)
 * @param {{instanceId:string, nonce:string, timeoutMs?:number, signal?:AbortSignal, headers?:object, isLanHost?:Function}} [options]
 * @returns {Promise<{ok:boolean, status:number, body:object|null, presentedSpki:string}>} `presentedSpki`
 *          is the 64-hex SPKI of the leaf the box presented, or '' when it could not be read
 */
function fetchLanKeyProof(url, { instanceId, nonce, timeoutMs = null, signal, headers = null, isLanHost = null } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = _parse(url);
    if (!parsed || parsed.protocol !== 'https:' || !_isLanDial(parsed.hostname, isLanHost)) {
      reject(transportError(S.PEER_TRANSPORT_CODES.TLS_CAPTURE_NOT_LAN));
      return;
    }
    const outbound = { 'content-type': 'application/json', ...(headers && typeof headers === 'object' ? headers : {}) };
    if (carriesPeerCredential(outbound)) {
      reject(transportError(S.PEER_TRANSPORT_CODES.TLS_CAPTURE_CREDENTIAL_REFUSED));
      return;
    }
    const requested = Number(timeoutMs);
    // Low-connectivity: with no caller deadline the proof follows the box's RTO (floor 3 s,
    // 3 RTO, ceiling 15 s) — exactly LAN_KEY_PROOF_TIMEOUT_MS while unmeasured or with the flag off.
    const deadline = Number.isFinite(requested) && requested > 0
      ? requested
      : S.lqWiring.linkBudgetMs(instanceId, LAN_KEY_PROOF_TIMEOUT_MS, S.LAN_KEY_PROOF_BUDGET, { path: 'direct' }); // A LAN-only dial
    const body = JSON.stringify({ instanceId: String(instanceId === undefined || instanceId === null ? '' : instanceId), nonce: String(nonce === undefined || nonce === null ? '' : nonce) });
    let presentedSpki = '';
    let settled = false;
    let detach = () => {}; // as `_pinnedFetch` (line 510) — the abort listener is released on EVERY exit
    const settle = () => {
      if (settled) return false;
      settled = true;
      detach();
      return true;
    };
    const fail = (error) => {
      if (!settle()) return;
      if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR') && signal && signal.reason instanceof Error) {
        reject(signal.reason);
        return;
      }
      reject(error);
    };
    // The same factory technique `_pinnedFetch` uses: `signal` is spread into `tls.connect` so an
    // abort settles the handshake at the caller's own deadline, and the leaf is captured from the
    // socket the moment it is proved — before any byte of the request would be written.
    const createConnection = (options, callback) => {
      let done = false;
      const finish = (error, socket) => { if (done) return; done = true; callback(error, socket); };
      let socket;
      try {
        socket = tls.connect({ ...options, rejectUnauthorized: false, ...(signal ? { signal } : {}) });
      } catch (error) { finish(error); return undefined; }
      socket.setTimeout(deadline, () => socket.destroy(transportError(S.PEER_TRANSPORT_CODES.TLS_CAPTURE_TIMEOUT)));
      socket.once('secureConnect', () => {
        socket.setTimeout(0);
        try { presentedSpki = certificateSpkiSha256(socket.getPeerCertificate(false)); } catch { presentedSpki = ''; }
        finish(null, socket);
      });
      socket.once('error', (error) => finish(error));
      return undefined;
    };
    let req;
    try {
      req = https.request(`${parsed.origin}${LAN_KEY_PROOF_PATH}`, {
        method: 'POST',
        headers: { ...outbound, 'content-length': Buffer.byteLength(body) },
        createConnection,
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > S.LAN_KEY_PROOF_MAX_BYTES) { res.destroy(); fail(transportError(S.PEER_TRANSPORT_CODES.TLS_CAPTURE_OVERSIZE)); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (!settle()) return;
          const text = Buffer.concat(chunks).toString('utf8');
          let parsedBody = null;
          try { parsedBody = text ? JSON.parse(text) : null; } catch { parsedBody = null; }
          const status = Number(res.statusCode) || 0;
          resolve({ ok: status >= 200 && status < 300, status, body: parsedBody, presentedSpki });
        });
        res.on('error', fail);
      });
    } catch (error) {
      fail(error);
      return;
    }
    if (signal) {
      const abort = () => req.destroy(signal.reason instanceof Error ? signal.reason : transportError('peer_request_aborted'));
      if (signal.aborted) abort();
      else {
        signal.addEventListener('abort', abort, { once: true });
        detach = () => signal.removeEventListener('abort', abort);
      }
    }
    req.on('error', fail);
    req.end(body);
  });
}
exports.pinHandshakeCeilingMs = pinHandshakeCeilingMs;
exports.connectBudgetMs = connectBudgetMs;
exports.transportError = transportError;
exports.certificateSpkiSha256 = certificateSpkiSha256;
exports._pinMismatchFields = _pinMismatchFields;
exports._parse = _parse;
exports._originOf = _originOf;
exports._normalizeFingerprint = _normalizeFingerprint;
exports._headerValue = _headerValue;
exports.carriesPeerCredential = carriesPeerCredential;
exports.isPrivateLanHost = isPrivateLanHost;
exports.pinFor = pinFor;
exports.spkiPinFor = spkiPinFor;
exports._pinFields = _pinFields;
exports._pinMatches = _pinMatches;
exports.rowForOrigin = rowForOrigin;
exports.createRowPinnedFetch = createRowPinnedFetch;
exports.checkPinnedIdentity = checkPinnedIdentity;
exports.setTunnelDialer = setTunnelDialer;
exports._failureRank = _failureRank;
exports._mostSpecificFailure = _mostSpecificFailure;
exports._destroyQuietly = _destroyQuietly;
exports._startPinnedAttempt = _startPinnedAttempt;
exports._racePinned = _racePinned;
exports._pinnedCreateConnection = _pinnedCreateConnection;
exports._isLanDial = _isLanDial;
exports.pinnedDialOptions = pinnedDialOptions;
exports._fetchLikeResponse = _fetchLikeResponse;
exports._webStreamOf = _webStreamOf;
exports._isWebStreamBody = _isWebStreamBody;
exports._pinnedDirectAgent = _pinnedDirectAgent;
exports._noteSocketPath = _noteSocketPath;
exports._noteSocketConnect = _noteSocketConnect;
exports._purposeOf = _purposeOf;
exports._setPeerRequestLogForTests = _setPeerRequestLogForTests;
exports._bodyByteLength = _bodyByteLength;
exports.classifyVia = relayCount.classifyVia;
exports.keepAliveEnabled = keepAliveEnabled;
exports._destroyAgentQuietly = _destroyAgentQuietly;
exports.pinnedKeepAliveAgent = pinnedKeepAliveAgent;
exports.dropPinnedAgents = dropPinnedAgents;
exports.dropPinnedAgentsForRow = dropPinnedAgentsForRow;
exports._keepAliveAgentForTests = _keepAliveAgentForTests;
exports._resetKeepAliveForTests = _resetKeepAliveForTests;
exports._pinnedFetch = _pinnedFetch;
exports.peerFetch = peerFetch;
exports.peerWsOptions = peerWsOptions;
exports.boundedPeerWsOptions = boundedPeerWsOptions;
exports.fetchLanKeyProof = fetchLanKeyProof;
