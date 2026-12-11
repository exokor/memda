'use strict';

// The MEMBER side of pairing, moved OUT of lib/api/machines.js unchanged in
// behaviour except for the two bounded send sites below.
//
// WHY THE MOVE. POST /api/machines/pair and POST /api/machines/:id/remove are ~200 lines of
// dial/verify/credential policy that made lib/api/machines.js the largest handler file in the
// project. They are mechanically relocated here behind an explicit dependency-injection wrapper
// (configure) — no prose compaction, no unrelated refactor: every identity-before-secret step,
// candidate pin, expected-id upgrade ack, pre-auth code, rate/backoff, per-target credential,
// registry notify and owner-mutation await is preserved exactly.
//
// WHAT CHANGED, and only this:
//   * the join's `members` is BOUNDED: self + the joined machine + at most the two pinned roots.
//   * the step-7 whole-roster fan-out to every leaf is REPLACED by ONE bounded directory
//     announcement (lib/population-directory.js) naming ONE member.
//   * a secure remove of a configured pool member is a PRIMARY-root operation and sends a constant
//     one-id roster DELTA, never a whole roster — and each delta's OUTCOME is recorded, so a member
//     that missed the removal is named (`rosterPending`, unioned into `unreachable`) instead of being
//     reported as coherent just because the token rotation reached it.

const machinePairing = require('../machine-pairing');
// The join-code TAG CHECK reads the
// leaf SPKI off a bare TLS handshake, before a single HTTP request byte — so it needs `node:crypto`
// (the timing-safe compare). The handshake itself is `lib/machine-pin-upgrade.js` `proveLanLeaf` (ONE
// bare-TLS read, shared with the hub-offers path's own pin proof); the pinned HTTP dial below still
// goes through lib/peer-transport.js.
const crypto = require('node:crypto');
const directory = require('../population-directory');
// The ONE managed-tunnel predicate
// (lib/canonical-origin.js). Pairing is a machine-URL write site too, so it refuses a phone-ingress
// address the same way every other write site does.
const { machineUrlIsPhoneIngress, MACHINE_URL_PHONE_INGRESS } = require('../canonical-origin');
// The ONE peer transport every dial
// that can walk a LAN-first url list goes through. Read-only here — its pin machinery is complete;
// this file only decides WHETHER a first-contact dial is a pinned private-LAN `https` dial and hands
// it the `f` the pairing string carried. Nothing here opens its own socket.
const peerTransport = require('../peer-transport');
// The ONE bare-TLS leaf read (`proveLanLeaf`) and the ONE hub-side pin
// proof (`proveAndPinLanTls`) — the tag check below reuses the reader, so both pairing directions read
// a LAN leaf off the identical handshake.
const pinUpgrade = require('../machine-pin-upgrade');
// The ONE dial ordering. Every leg here carries THIS member's pool bearer, so it
// takes the bearer list.
const { bearerDialCandidates } = require('../member-dial-candidates');
// The pairing attempt
// registry. The POST records the five fixed phases here so a browser poller can read them (the GET
// route lives in lib/api/machines/parts/02-handle-machine.js); the module is pure and in-memory.
const pairAttempts = require('../machine-pair-attempts');
// Low-connectivity: the pair/roster dials to a target that already has an
// instance id follow its measured RTO; the two constants below stay the floors.
const lqWiring = require('../link-quality-wiring');

// The identity probe is a reachability check, not a data fetch — it must not hold a request
// open on a box that is merely slow to answer.
const PAIR_PROBE_TIMEOUT_MS = 5000;
// Roster pushes and rotation calls are best-effort against a possibly-dead member.
const PAIR_PUSH_TIMEOUT_MS = 10000;
// The budgets' shapes. Neither dial is a LAN sweep (see SWEEP_CONNECT_TIMEOUT_MS).
const PAIR_PROBE_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 20_000 });
const PAIR_PUSH_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });

// How a join code with no typed address is FOUND. At most this many bare-TLS tag
// checks are in flight at once, and a SWEEP candidate (a bare IP on the hub's own /24) gets a
// tighter connect bound than a browsed/typed url: a /24 is up to 254 hosts, and the great majority
// are simply not there, so a swept dial must not hold the request open the way a known address may.
const SWEEP_TAGCHECK_CONCURRENCY = 32;
const SWEEP_CONNECT_TIMEOUT_MS = 400;

// The two typed refusals a pinned first-contact dial can raise (peer-transport's fixed
// vocabulary — one string, never a path, host or credential).
const TLS_PIN_MISSING = peerTransport.PEER_TRANSPORT_CODES.TLS_PIN_MISSING;
const TLS_PIN_MISMATCH = peerTransport.PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH;
// A private-LAN `http:` candidate is refused (no socket) — the same code the transport's own
// credentialed plaintext refusal raises, so the vocabulary stays one string.
const PLAINTEXT_REFUSED = peerTransport.PEER_TRANSPORT_CODES.PLAINTEXT_REFUSED;

let _deps = {
  db: null,
  registry: null,
  pool: null,
  readJsonRequestBody: null,
  sendJsonResponse: null,
  ready: null,
  fetchImpl: null,
  now: null,
  instanceId: null,
  rosterMembers: null,
  selfMember: null,
  peerHeadersFor: null,
  reachLinked: null,
  configuration: null,
  directory: null,
  // The attempt registry and the logger the timing line is written to, both injected
  // where this module's deps are assembled (lib/api/machines/parts/01-self-hub.js).
  attempts: null,
  logger: null,
  // The LAN discovery backend (lib/pool-discovery.js) — the mDNS advertise/browse this
  // hub uses to FIND a joining machine with no typed address. Injected so a test drives fake
  // processes; null means "require the real module" (`_discovery()`).
  discovery: null,
};

function _defaultDeps() {
  return {
    db: null,
    registry: null,
    pool: null,
    readJsonRequestBody: null,
    sendJsonResponse: null,
    ready: null,
    fetchImpl: null,
    now: null,
    instanceId: null,
    rosterMembers: null,
    selfMember: null,
    peerHeadersFor: null,
    // The hub credential engine (value or accessor) whose `forgetMemberWraps`
    // drops a departing machine's wrap; see `_credentials()`.
    credentials: null,
    reachLinked: null,
    configuration: null,
    directory: null,
    attempts: null,
    logger: null,
    discovery: null,
  };
}

function _directory() {
  return _deps.directory || directory;
}

// The registry a bare harness (a unit test that configured this module without one) still
// gets, so `handleMachinesPair` never needs a null check of its own.
let _fallbackAttempts = null;
function _attempts() {
  const injected = _deps.attempts;
  if (injected && typeof injected.begin === 'function' && typeof injected.get === 'function') return injected;
  if (!_fallbackAttempts) _fallbackAttempts = pairAttempts.createPairAttempts();
  return _fallbackAttempts;
}

/** The LAN discovery backend — the injected fake in a test, lib/pool-discovery.js in production. */
function _discovery() {
  if (_deps.discovery && typeof _deps.discovery === 'object') return _deps.discovery;
  return require('../pool-discovery');
}

/**
 * The reach step names ONE candidate by HOST only. `URL.host` is the authority (host:port) — a
 * path, query, pairing code, pin or `ctmpool1_` token can never reach the snapshot through here.
 */
function _hostOf(url) {
  try {
    return new URL(String(url === undefined || url === null ? '' : url)).host;
  } catch {
    return ''; // expected: an unparsable candidate has no host to name
  }
}

/**
 * The ONE timing line every attempt writes at its end, tracked or not. The id is truncated to
 * 8 characters and the outcome is the closed code the registry already narrowed, so the line can
 * carry no `://`, host, url, pairing code or token.
 */
function _logPairAttempt(attempt, candidates) {
  const logger = _deps.logger;
  if (!logger || typeof logger.log !== 'function') return;
  const id = String(attempt.id || '');
  const t = attempt.timings();
  logger.log(
    `[machine-pair] attempt=${id ? id.slice(0, 8) : '-'} outcome=${attempt.outcome || 'machine_pair_failed'}`
    + ` totalMs=${t.totalMs} readMs=${t.readMs} reachMs=${t.reachMs} joinMs=${t.joinMs} saveMs=${t.saveMs} announceMs=${t.announceMs}`
    + ` candidates=${Number(candidates) || 0}`,
  );
}

function configure(deps = {}) {
  _deps = { ..._deps, ...(deps && typeof deps === 'object' ? deps : {}) };
  // The directory service is a shared singleton with its own lazy fallbacks; forward whatever this
  // module was given so both entrypoints (machines + machine-pool) converge on one configuration.
  _directory().configure({
    configuration: _deps.configuration || null,
    listRows: () => (_deps.db && typeof _deps.db.listMachineRows === 'function' ? _deps.db.listMachineRows() : []),
    isPoolMember: (id) => _pool().isMember(id),
    selfMember: () => _selfMember(),
    selfInstanceId: () => _instanceId(),
    fetchImpl: _deps.fetchImpl || null,
    now: _deps.now || null,
  });
}

function _resetForTests() {
  _deps = _defaultDeps();
}

/** The boot read's promise (server.js _machinePoolReady); both handlers here MUTATE the pool. */
function ready() {
  const source = _deps.ready;
  if (typeof source === 'function') return Promise.resolve(source());
  return source || Promise.resolve();
}

function _send(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** This machine's own minted id — '' rather than a throw before boot has primed identity. */
function _instanceId() {
  if (typeof _deps.instanceId === 'function') {
    try { return String(_deps.instanceId() || ''); } catch { return ''; }
  }
  try {
    const identity = require('../instance-identity-access').getInstanceIdentity({ required: false });
    return (identity && identity.instanceId) || '';
  } catch {
    return ''; // expected: instance identity is not ready yet (early boot / pre-initDb)
  }
}

function _pool() {
  const source = _deps.pool;
  if (typeof source === 'function') return source();
  return source || require('../machine-pool').getMachinePool();
}

/**
 * The credential engine whose `forgetMemberWraps` drops the departing machine's
 * wrap. Resolved like `_pool` above — a caller may inject the instance directly (a route test does) or
 * an accessor (production: lib/api/machines/parts/01-self-hub.js passes `() => …credentials()`, because
 * the machines cluster is configured BEFORE the engine exists). Absent/unready is `null`, never a throw:
 * the wrap-drop is best-effort and must not fail a machine removal.
 */
function _credentials() {
  const source = _deps.credentials;
  if (typeof source === 'function') {
    try { return source() || null; } catch { return null; }
  }
  return source || null;
}

/**
 * The credential this member dials ONE target with (pool for a pool member, env
 * otherwise). Used for OPERATING calls — the roster delta and the rotate — where the target is a
 * machine this pool already holds. The identity PROBE and the JOIN hand-off deliberately do NOT use
 * it: neither carries an Authorization header.
 */
function _peerHeadersFor(instanceId) {
  if (typeof _deps.peerHeadersFor === 'function') {
    try { return _deps.peerHeadersFor(instanceId) || {}; } catch { return {}; }
  }
  try {
    return require('../remote-machine-create').buildPeerControlHeaders(process.env, { instanceId }) || {};
  } catch {
    return {}; // expected: no credential configured — the call goes out anonymous and is refused
  }
}

/**
 * The TEST SEAM for the private-LAN predicate (lib/peer-transport.js:236-244's precedent). A
 * case that must exercise the LAN rule without dialling an off-host address passes its own predicate;
 * production passes nothing, so the rule is `isPrivateLanHost` itself.
 */
function _isLanHost() {
  return typeof _deps.isLanHost === 'function' ? _deps.isLanHost : null;
}

/** The ONE private-LAN predicate — the seam-aware rule both the `https` and `http` branches use. */
function _isPrivateLanParsed(parsed) {
  const isLanHost = _isLanHost();
  return isLanHost ? isLanHost(parsed.hostname) === true : peerTransport.isPrivateLanHost(parsed.hostname);
}

/** The parsed url when `url` is a PRIVATE LAN `https` dial, else null — precondition. */
function _lanHttpsDial(url) {
  // The rule itself is ONE helper (lib/machine-pin-upgrade.js `lanHttpsDial`), so the hub-offers
  // path's pin proof classifies an address exactly as the tag-check path does. The local `_isLanHost()`
  // test seam is forwarded unchanged.
  return pinUpgrade.lanHttpsDial(url, _isLanHost());
}

/** The parsed url when `url` is a PRIVATE LAN `http:` dial to refuse, else null (no socket). */
function _lanHttpDial(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url === undefined || url === null ? '' : url));
  } catch {
    return null; // expected: an unparsable dial url is never a LAN dial — the caller's own fetch dials it
  }
  if (parsed.protocol !== 'http:') return null;
  return _isPrivateLanParsed(parsed) ? parsed : null;
}

/**
 * the synthetic one-url row a pinned first-contact dial uses. The url's OWN origin is the
 * single advertised url, so `pinFor` accepts the pin for exactly this address and no other — a pin is
 * evidence about ONE address. Returns null for every url that is not a private-LAN `https` dial.
 */
function _pinnedLanRow(url, pin) {
  const parsed = _lanHttpsDial(url);
  if (!parsed) return null;
  return { lanTls: { fingerprint: String(pin === undefined || pin === null ? '' : pin), urls: [parsed.origin] } };
}

/**
 * may an ADVERTISED url join the stored dial list? Every non-LAN url may (`peerFetch`
 * leaves it to the caller's own transport). A private-LAN `https` url may ONLY when `pinFor` resolves
 * a pin for its own origin out of `lanTls` — one pin per origin, exactly as `lib/peer-transport.js`
 * reads it — because an unpinned LAN https dial is refused before a socket opens and would be stored
 * as a fallback that can never be used.
 */
function _advertisedUrlDialable(url, lanTls) {
  if (!_lanHttpsDial(url)) return true;
  return !!peerTransport.pinFor(url, { lanTls });
}

/**
 * One JSON round trip's result from either transport — the three fields `_fetchJson` promises, plus
 * `peerCertificate`: the leaf the pinned handshake PROVED, read off the response's
 * TLS socket BEFORE the body is consumed. null on the caller's own transport, which has no local
 * socket — so only a proven pinned dial ever carries one.
 */
async function _jsonResult(res) {
  const peerCertificate = res && typeof res === 'object' && 'peerCertificate' in res ? res.peerCertificate : null;
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null; // expected: a non-JSON body is reported by status alone, never as a transport fault
  }
  return { ok: !!res.ok, status: Number(res.status) || 0, body: parsed, peerCertificate };
}

/** The typed pin refusal a peer-transport rejection carries, or '' for every other transport fault. */
function _pinRefusalCode(error) {
  const code = String((error && error.code) || '');
  return code === TLS_PIN_MISSING || code === TLS_PIN_MISMATCH ? code : '';
}

/** The most specific refusal any candidate produced — never a bare machine_unreachable when known. */
function _mostSpecificFailure(failures) {
  const codes = new Set((Array.isArray(failures) ? failures : []).map((entry) => entry && entry.code).filter(Boolean));
  if (codes.has(TLS_PIN_MISSING)) return TLS_PIN_MISSING;
  if (codes.has(TLS_PIN_MISMATCH)) return TLS_PIN_MISMATCH;
  // a plaintext refusal is more specific than a bare unreachable, less than a pin refusal.
  if (codes.has(PLAINTEXT_REFUSED)) return PLAINTEXT_REFUSED;
  return 'machine_unreachable';
}

/**
 * the all-candidates-failed 502 body. It names EVERY candidate's typed failure in dial
 * order, host:port only (never a path, query, code or token). `error` and `detail` are unchanged.
 */
function _allCandidatesFailedBody(failures) {
  return {
    ok: false,
    error: _mostSpecificFailure(failures),
    detail: `${failures.length} candidate(s) tried`,
    failures: failures.map((entry) => ({ host: _hostOf(entry.url), code: entry.code })),
  };
}

/**
 * One JSON round trip with a deadline (AbortSignal.timeout, the codebase's non-timer deadline).
 *
 * the rule is evaluated BEFORE any socket is opened
 *   a PRIVATE LAN `https` url  pin present -> dial through `peerFetch` under the pin (the leaf is
 *                              verified during the handshake; a mismatch fails during it);
 *                              pin absent  -> `{ ok:false, status:0, code:'machine_tls_pin_missing' }`
 *                              and NO socket — the `pinnedDialOptions` throw is converted to this
 *                              typed RESULT and never escapes as an exception;
 *   a PRIVATE LAN `http` url -> `{ ok:false, status:0, code:'machine_plaintext_refused' }` and NO
 * socket: the pool token the join hands over must never cross an
 *                              unencrypted LAN link, pinned or not;
 *   anything else (tailnet name/IP, public, loopback, non-LAN http) -> the platform fetch, byte-for-byte.
 * Both paths keep `AbortSignal.timeout`, so every dial stays bounded.
 */
function _fetchJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = PAIR_PUSH_TIMEOUT_MS, pin = '' } = {}) {
  // Evaluated BEFORE any deadline, init or socket — a private-LAN `http` dial never leaves here.
  if (_lanHttpDial(url)) return Promise.resolve({ ok: false, status: 0, code: PLAINTEXT_REFUSED });
  const fetchFn = _deps.fetchImpl || global.fetch;
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  const init = {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === null ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === null ? undefined : JSON.stringify(body),
    signal,
  };
  // Sign a peer-credentialled request here — this helper's non-LAN path dials
  // `global.fetch` directly (not lib/peer-transport.js's seam). A no-op for the identity probe and the
  // join hand-off, which deliberately carry no Authorization, and for the pinned-LAN leg below, which
  // then hands `peerFetch` an already-signed request (so nothing is double-signed).
  init.headers = require('../peer-sign').signOutboundPeerHeaders({
    url, method: init.method, headers: init.headers, body: init.body,
  }).headers;
  const row = _pinnedLanRow(url, pin);
  if (row) {
    // `pinFor` is exactly the missing-pin branch `pinnedDialOptions` would throw on; asking it here
    // keeps the refusal a typed result with no socket and no escaping exception.
    if (!peerTransport.pinFor(url, row)) return Promise.resolve({ ok: false, status: 0, code: TLS_PIN_MISSING });
    return peerTransport.peerFetch(url, init, { row, fetchImpl: fetchFn, isLanHost: _isLanHost() })
      .then(_jsonResult)
      .catch((error) => ({ ok: false, status: 0, code: _pinRefusalCode(error) }));
  }
  if (typeof fetchFn !== 'function') return Promise.resolve({ ok: false, status: 0, body: null });
  return fetchFn(url, init).then(_jsonResult).catch(() => ({ ok: false, status: 0, body: null }));
}

/** The identity answer's instance id — the same three shapes lib/machine-registry.js accepts. */
function _manifestInstanceId(body) {
  const manifest = (body && (body.manifest || body.instance)) || body || {};
  return String(
    manifest.instanceId || manifest.instance_id || manifest.id
    || (body && (body.instanceId || body.instance_id)) || '',
  ).trim();
}

/**
 * step 2: the UNAUTHENTICATED identity probe. Reachable-and-matching /
 * reachable-but-different / unreachable are three DIFFERENT answers — collapsing them is what makes a
 * mis-pasted pairing string silently pair the wrong machine.
 *
 * `pin` is the box's LAN fingerprint from the pairing string (`f`). It is threaded into
 * the dial so a private-LAN `https` probe is pinned or refused; a `code` is reported back so the
 * caller can type the failure instead of flattening it to unreachable.
 */
async function _probeInstanceId(url, pin = '') {
  const res = await _fetchJson(`${url}/api/machine-pairing/identity`, {
    headers: {},
    timeoutMs: PAIR_PROBE_TIMEOUT_MS,
    pin,
  });
  if (!res.ok) return { ok: false, code: res.code || '' };
  const instanceId = _manifestInstanceId(res.body);
  if (!instanceId) return { ok: false };
  // the join record's pin is the PROVEN leaf's, not a field the peer sent. The
  // pinned handshake already proved the fingerprint equals `pin`; the SPKI hash comes from the SAME
  // certificate object the handshake presented (`res.peerCertificate`), re-derived with the transport's
  // own helper. A caller's own transport has no socket ⇒ '' (the fingerprint alone still rides).
  const cert = res.peerCertificate;
  const presentedFingerprint = String((cert && cert.fingerprint256) || '').replace(/[\s:]/g, '').toLowerCase();
  return {
    ok: true,
    instanceId,
    presentedFingerprint: presentedFingerprint || String(pin || '').replace(/[\s:]/g, '').toLowerCase(),
    presentedSpki: peerTransport.presentedSpki(cert),
  };
}

/**
 * The JOIN-CODE TAG CHECK. Open ONE bare
 * TLS connection to `url`, read the leaf's SPKI from the handshake itself, compute
 * `joinTag(code8, presentedSpki)` and compare it with the tag the operator carried — with
 * `crypto.timingSafeEqual`, so a near-miss is not distinguishable from any other.
 *
 * This IS the join code's whole point: the hub PROVES the box's LAN pin from the TLS handshake ALONE,
 * before one HTTP request byte is written. The socket is destroyed the moment the leaf is read; no
 * `/identity`, no `/join`, nothing reaches the box on a mismatch — so a wrong tag costs the box
 * nothing (its own 5-miss burn is never reached) and leaks nothing (the tag is never sent).
 * `rejectUnauthorized:false` because the PIN, not a trust store, is what this side verifies — the
 * chain is proven a moment later by today's pinned identity probe, dialled under this very pin.
 *
 * @param {string} url a private-LAN `https` origin — the caller (`_lanHttpsDial`) has already classified it
 * @param {string} code8 the 8-symbol code from the join code
 * @param {string} tag4 the 4-symbol tag from the join code
 * @param {{timeoutMs?:number}} [options]: the handshake bound. A typed/browsed url keeps
 *          `PAIR_PROBE_TIMEOUT_MS`; a SWEEP candidate passes the tighter `SWEEP_CONNECT_TIMEOUT_MS`.
 * @returns {Promise<{ok:true, fingerprint:string, spki:string} | {ok:false, code:string}>} `fingerprint`
 *          is the PROVEN leaf's 64-hex certificate fingerprint (the value `pinFor` compares), `spki`
 *          its 64-hex SPKI hash
 */
async function _tagCheck(url, code8, tag4, { timeoutMs = PAIR_PROBE_TIMEOUT_MS } = {}) {
  // The bare-TLS read itself is ONE helper (`lib/machine-pin-upgrade.js` `proveLanLeaf`, the
  // same technique this function used to inline) — the hub-offers path's own pin proof reuses it, so
  // there is exactly one place that reads a LAN leaf off a handshake.
  const proof = await pinUpgrade.proveLanLeaf(url, { timeoutMs });
  // expected: an unparsable url is never dialled, and a candidate that answered with no parseable leaf
  // can never match a tag — both are "this candidate did not prove the tag", never a throw to the caller
  if (!proof.ok) return { ok: false, code: proof.code === 'machine_lan_pin_unproven' ? 'machine_join_code_mismatch' : proof.code };
  let presented = '';
  if (proof.spki) {
    try { presented = machinePairing.joinTag(code8, proof.spki); } catch { presented = ''; } // expected: a malformed code/spki is a non-match, never a throw to the caller
  }
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(String(tag4 === undefined || tag4 === null ? '' : tag4), 'utf8');
  const match = a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  // The PROVEN fingerprint rides back so `pinByUrl` can hand today's pinned path the
  // exact value the handshake presented — never a field the peer sent.
  return match ? { ok: true, fingerprint: proof.fingerprint, spki: proof.spki } : { ok: false, code: 'machine_join_code_mismatch' };
}

/**
 * Parse the request's `joinCode` (or fall through to the pairing string / `code`
 * field). Returns `{ code, split, error }`:
 *   * no `joinCode` ⇒ `code` is today's field (`parsed.code` or `normalizeCode(body.code)`), `split` null.
 *   * a well-formed 12-symbol `joinCode` ⇒ `code = split.code` (its first 8 symbols), `split = {code, tag}`.
 *   * a non-empty `joinCode` that is not 12 alphabet symbols ⇒ `error = 'join_code_invalid'` (a 400).
 * `joinSplit` non-null is the ONE flag that switches the handler onto the tag-check path: the
 * candidates are then the typed `url` only, and no pairing-string pin is taken.
 */
function _joinCodeInput(body, parsed) {
  const fallbackCode = parsed ? parsed.code : machinePairing.normalizeCode(body && body.code);
  const raw = body && body.joinCode !== undefined && body.joinCode !== null ? String(body.joinCode) : '';
  if (!raw.trim()) return { code: fallbackCode, split: null, error: '' };
  const split = machinePairing.splitJoinCode(raw);
  if (!split) return { code: '', split: null, error: 'join_code_invalid' };
  return { code: split.code, split, error: '' };
}

/**
 * The join-code TAG CHECK loop, run BEFORE any HTTP request. Every private-LAN
 * `https` candidate in `dialOrder` is opened with a bare TLS handshake (`_tagCheck`) and its leaf
 * SPKI's tag compared against the operator's. A candidate that is NOT a private-LAN `https` url
 * skips the check and is dialled as today (WebPKI — the tag is a LAN-key commitment, meaningless off
 * a LAN). On the first match `pinByUrl[url]` is set to the PROVEN leaf fingerprint, so today's
 * pinned path (identity probe → join → row) runs UNCHANGED with `code = code8`.
 *
 * @returns {Promise<string>} '' when nothing needs dialling unproven — either no LAN candidate was
 *   present (a non-LAN url is dialled as today), or one matched. Otherwise the refusal code, and
 *   nothing may be dialled (the pool secret must never ride to an address whose key the tag did not
 *   prove): 'machine_join_code_mismatch' when at least one LAN candidate completed a handshake whose
 *   key did not match, else 'machine_unreachable' (no LAN candidate answered at all — a wrong or
 *   firewalled address must not read as a wrong code).
 */
async function _pinJoinCode(split, dialOrder, pinByUrl) {
  let refusal = '';
  for (const candidate of dialOrder) {
    if (!_lanHttpsDial(candidate)) continue; // not a LAN dial: no tag to check — dialled as the code+url path is today
    const verdict = await _tagCheck(candidate, split.code, split.tag);
    if (verdict.ok) {
      pinByUrl.set(candidate, verdict.fingerprint);
      return '';
    }
    if (refusal !== 'machine_join_code_mismatch') refusal = verdict.code;
  }
  return refusal;
}

/**
 * Prove ONE url out of a DISCOVERED candidate list and return it with the leaf
 * fingerprint the handshake presented — or null when nothing proved the tag.
 *
 * This is deliberately NOT `_pinJoinCode`: that loop treats a non-LAN candidate as "dial it as today"
 * (the WebPKI path a TYPED url may take). A DISCOVERED candidate has no such path — says a
 * discovered host, port or TXT field is only a candidate, so a record that is not a private-LAN
 * `https` dial is DROPPED here rather than dialled unproven. At most `concurrency` handshakes are in
 * flight, so a /24 (254 urls) can never open 254 sockets at once.
 *
 * @returns {Promise<{url:string, fingerprint:string}|null>}
 */
async function _firstTagMatch(candidates, split, { concurrency = SWEEP_TAGCHECK_CONCURRENCY, timeoutMs } = {}) {
  const targets = [];
  const seen = new Set();
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const url = String(candidate || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    if (!_lanHttpsDial(url)) continue; // Only a private-LAN https dial can carry a LAN tag
    targets.push(url);
  }
  const width = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : SWEEP_TAGCHECK_CONCURRENCY;
  for (let i = 0; i < targets.length; i += width) {
    const slice = targets.slice(i, i + width);
    const verdicts = await Promise.all(slice.map((url) => _tagCheck(url, split.code, split.tag, timeoutMs ? { timeoutMs } : undefined)));
    const at = verdicts.findIndex((verdict) => !!(verdict && verdict.ok));
    if (at >= 0) return { url: slice[at], fingerprint: verdicts[at].fingerprint };
  }
  return null;
}

/**
 * A join code with NO typed
 * url is found for the caller. BROWSE the system mDNS daemon first (a joiner advertising
 * `_ctm-join._tcp`); if no browsed record's tag matches, fall back to a bounded SWEEP of this hub's
 * own private /24 on the LAN port(s). Every candidate is proven by `_firstTagMatch` — a bare TLS
 * handshake, tag compared timing-safe, socket destroyed before a byte — and ONLY a match is pushed
 * into `dialOrder` with its PROVEN fingerprint in `pinByUrl`, so the pinned path below then runs
 * exactly as it does for a typed url. Nothing is dialled unproven.
 *
 * @returns {Promise<string>} the matched url, or '' when nothing nearby proved the tag
 */
async function _joinCandidate(split, dialOrder, pinByUrl) {
  const discovery = _discovery();
  const hosted = await discovery.browse(); // contracted to [] on every failure — never a throw
  const browsed = await _firstTagMatch((Array.isArray(hosted) ? hosted : []).map((record) => record && record.url), split);
  // The sweep is the daemon-less fallback — a bare /24 dial, bounded tighter than a browsed url.
  const matched = browsed || await _firstTagMatch(discovery.sweepCandidates({}), split, { timeoutMs: SWEEP_CONNECT_TIMEOUT_MS });
  if (!matched) return '';
  dialOrder.push(matched.url);
  pinByUrl.set(matched.url, matched.fingerprint);
  return matched.url;
}

/**
 * The ONE refusal decision that sits between candidate resolution and the dial. A join
 * code with NO typed url is first FOUND for us (`_joinCandidate`: browse, then sweep); if
 * nothing nearby proved the tag the request is refused `machine_join_none_nearby` (404) — a typed url
 * never reaches this branch and keeps `pairing_string_invalid` (400) exactly as today. Never dials,
 * pins or fetches: the caller applies the verdict.
 *
 * @returns {Promise<{status:number, error:string}|null>} the refusal, or null when the request may proceed
 */
async function _resolveNearby(joinSplit, dialOrder, pinByUrl, code) {
  if (joinSplit && !dialOrder.length && !await _joinCandidate(joinSplit, dialOrder, pinByUrl)) {
    return { status: 404, error: 'machine_join_none_nearby' };
  }
  if (code.length !== machinePairing.CODE_LENGTH || !dialOrder.length) {
    return { status: 400, error: 'pairing_string_invalid' };
  }
  return null;
}

/** This machine's roster as the wire carries it, from lib/api/machine-pool.js (ONE owner). */
function _rosterMembers() {
  if (typeof _deps.rosterMembers === 'function') {
    try { return _deps.rosterMembers() || []; } catch { return []; }
  }
  return require('./machine-pool').rosterMembers();
}

/** Is instanceId reached over a reach link on THIS process? Guarded + lazy. */
function _isReachLinked(instanceId) {
  const id = String(instanceId || '');
  if (!id) return false;
  if (typeof _deps.reachLinked === 'function') {
    try { return !!_deps.reachLinked(id); } catch { return false; }
  }
  try {
    return !!require('../reach-links').getLinkStore().live(id);
  } catch {
    return false; // expected: no reach-link store means nothing is reached over a link
  }
}

/** The ONE dial list for one roster entry — `bearerDialCandidates`, else the row's own. */
function _targetUrls(target) {
  const listed = bearerDialCandidates(target).map((candidate) => _normalizeDialUrl(candidate.url)).filter(Boolean);
  if (listed.length) return listed;
  const rows = (_deps.db && typeof _deps.db.listMachineRows === 'function') ? (_deps.db.listMachineRows() || []) : [];
  const row = rows.find((entry) => String((entry && entry.instanceId) || '') === String((target && target.instanceId) || ''));
  return _rowDialUrls(row);
}

/**
 * One POST to a target in the dial order; the credential is THIS member's, per target. Returns
 * the transport result `{ ok, status, body }` of the FIRST candidate that answered (callers
 * that must tell "the target refused my credential" from "nothing answered" read `status`/`body`; a
 * caller that only needs reachability reads `ok`). No candidate answered ⇒ `{ ok:false, status:0 }`.
 */
async function _postToTarget(target, pathname, body, headers) {
  // A target row names its own machine, so its measured RTO stretches the push budget
  // (PAIR_PUSH_TIMEOUT_MS is the floor).
  const timeoutMs = lqWiring.linkBudgetMs(target && target.instanceId, PAIR_PUSH_TIMEOUT_MS, PAIR_PUSH_BUDGET);
  for (const base of _targetUrls(target)) {
    const res = await _fetchJson(`${base}${pathname}`, { method: 'POST', body, headers: headers || {}, timeoutMs });
    if (res.status) return res;
  }
  return { ok: false, status: 0, body: null };
}

/**
 * A target may have ALREADY converged on this rotation OUT-OF-BAND. Its
 * ambient registry sweep (`lib/machine-registry-rotation.js` `pullRotationIfBehind`) reads the
 * rotator's roster, sees a LATER `generation`, and adopts the NEW secret through
 * `GET /api/pool/rotation` — all BEFORE this machine's rotate push reaches it. The push still presents
 * the PRE-rotation credential (`oldHeaders` were captured before `pool.rotate()`), so the receiver,
 * whose CURRENT secret is now the new one, refuses it with `403 pool_secret_stale`
 * That is not an unreachable member: it holds
 * exactly the token this push carries in its body.
 *
 * ONE re-dial presents the NEW (current) secret. A 2xx proves the target already holds the new token —
 * a member may present its own CURRENT secret on a mutation route, which is precisely what admits
 * — so it counts as `rotated`. Every other answer (a second refusal, a transport fault) stays
 * `unreachable`. This accepts NO previous secret on the route: the receiver's `_refuseStaleSecret` is
 * unchanged, so the just-removed member C, which holds only the old secret, is still refused.
 */
async function _reDialRotateWithCurrentSecret(target, firstRes, newToken) {
  if (!firstRes || firstRes.status !== 403) return false;
  if (String((firstRes.body && firstRes.body.error) || '') !== 'pool_secret_stale') return false;
  const headers = { ...(_peerHeadersFor(target.instanceId)), authorization: `Bearer ${newToken}` };
  const res = await _postToTarget(target, '/api/pool/rotate', { token: newToken }, headers);
  return !!res.ok;
}

function _normalizeDialUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

/** The ONE dial order for a row — `bearerDialCandidates` (this leg carries the pool bearer). */
function _rowDialUrls(row) {
  return bearerDialCandidates(row).map((candidate) => _normalizeDialUrl(candidate.url)).filter(Boolean);
}

/**
 * Does the box at `url` still hold OUR pool? One authenticated
 * `GET /api/pool/roster` with the SAME per-target credential the roster pull uses
 * (lib/machine-registry.js `_pullRoster` — pool bearer + `X-CTM-Sync-Peer`/`X-CTM-Forwarded-By`
 * through `_peerHeadersFor`), so the question is asked exactly the way every other member-to-member
 * read asks it.
 *
 *   'ours'    a 2xx whose `poolId` is this member's own,
 *   'lost'    a 401/403 (the target cannot verify our bearer — no pool file, or another pool), or a
 *             2xx whose `poolId` is empty or somebody else's,
 *   'unknown' no HTTP answer at all (transport fault), or a status neither of the two above — the
 *             shape no version of this feature produces, so it is treated as "could not tell".
 */
async function _targetHoldsOurPool(url, instanceId) {
  const pool = _pool();
  const res = await _fetchJson(`${url}/api/pool/roster`, {
    headers: _peerHeadersFor(instanceId),
    // This read names its target, so its measured RTO stretches the budget.
    timeoutMs: lqWiring.linkBudgetMs(instanceId, PAIR_PROBE_TIMEOUT_MS, PAIR_PROBE_BUDGET),
  });
  if (!res.status) return 'unknown'; // transport fault: nothing answered, so nothing is disproved
  if (res.status === 401 || res.status === 403) return 'lost';
  if (res.status !== 200) return 'unknown';
  const ours = typeof pool.poolId === 'function' ? String(pool.poolId() || '') : '';
  const theirs = String((res.body && res.body.poolId) || '');
  return ours && theirs === ours ? 'ours' : 'lost';
}

/**
 * A repeat upgrade of a machine this member already holds, dialled at an address
 * that row already knows, is answered LOCALLY — no offer redeemed, no secret minted (the first join
 * burned the box's offers and its PRE-AUTH probe would now 404 as machine_unreachable).
 *
 * A member whose pool file is GONE (reinstall, `reset-local`) still
 * satisfies the guard (this member's own record is what is read, not the target's), so the ack alone
 * answered 201 "already" for a box that had nothing and the UI's "Upgrade connection" (which always
 * sends `expectedInstanceId`) could never repair it. The ack therefore asks the target first:
 *   'ours'    → the ack (with `verified: true`),
 *   'lost'    → null, so the call falls through to the REAL join path,
 *   'unknown' → the ack, with `verified: false` (nothing answered; the repeat is not disproved).
 * The verification dial hands over nothing but our own credential: no code redeemed, no token minted.
 */
async function _localUpgradeAck(expectedId, dialOrder) {
  const id = String(expectedId || '');
  if (!id) return null;
  const pool = _pool();
  if (typeof pool.isMember !== 'function' || !pool.hasPool() || !pool.isMember(id)) return null;
  const rows = (_deps && typeof _deps.db.listMachineRows === 'function') ? (_deps.db.listMachineRows() || []) : [];
  const row = rows.find((entry) => String((entry && entry.instanceId) || '') === id);
  if (!row) return null;
  const known = _rowDialUrls(row);
  const matched = (Array.isArray(dialOrder) ? dialOrder : []).map(_normalizeDialUrl).find((url) => known.includes(url));
  if (!matched) return null;
  const verified = await _targetHoldsOurPool(matched, id);
  if (verified === 'lost') return null; // The target does not hold our pool — join for real
  return {
    ok: true,
    already: true,
    verified: verified === 'ours',
    machine: { instanceId: id, url: matched, urls: known },
    pushed: [],
    unreachable: [],
  };
}

/**
 * The join's bounded members set. The SOURCE (this machine) comes from the live own-roster seam
 * — `lib/api/machine-pool.js`'s `selfUrls()` — NOT from a `machines` row: that table holds PEERS and
 * has no self row, so a self lookup found nothing and the source silently vanished from every join.
 * A source with no valid dial URL is refused by name BEFORE any code is spent or token handed over.
 *
 * The SOURCE is pushed FIRST
 * and its `urls` are handed over in `selfUrls()` order — LAN urls first. `members[0]` is therefore
 * this machine, and the address the joining box dials first is this machine's LAN url; nothing
 * between here and the wire may re-sort, pad or truncate that list. `buildJoinMembers` (the push
 * order in lib/population-directory.js) is the ONE place that decides it, and this call site only
 * supplies the own-roster entry it reads from.
 */
function _joinDirectoryMembers({ boxInstanceId, boxUrl }) {
  const rows = (_deps.db && typeof _deps.db.listMachineRows === 'function') ? (_deps.db.listMachineRows() || []) : [];
  return _directory().buildJoinMembers({
    selfMember: _selfMember(),
    newTarget: { instanceId: boxInstanceId, urls: [boxUrl] },
    rows,
    isPoolMember: (id) => _pool().isMember(id),
  });
}

/** This machine's own roster entry, read per call (never cached, never faked from a registry row). */
function _selfMember() {
  return _withOwnSelfFacts(_rawSelfMember());
}

/**
 * The SOURCE entry of the join must DECLARE this machine's own LAN pin, so the
 * receiving hub can bind its proof to it (SPKI-first, else fingerprint) instead of pinning whatever
 * leaf answers — there is no trust-on-first-use. The pin is read from `selfRecordNow()`, the ONE
 * owner of self facts (the same source `lib/api/machine-pool.js`'s seam publishes); a machine with no
 * LAN listener declares nothing (the key is omitted, never `{}`), and the hub then writes no pin.
 *
 * The SAME own entry also declares this machine's own `peer` block (memberKey + relay
 * origins), so the pairing itself stores the key the receiving hub needs to prove this machine's later
 * signed pool calls — no manifest probe has to reach the row first. The plumbing is already there:
 * `buildJoinMembers` carries `self.peer` (lib/population-directory.js `push(self..., self.peer)`) and
 * the join receiver stores it through `db.replaceRosterMachines`; only this own-entry read was missing
 * the block. Omitted when `selfRecordNow()` names none, never fabricated.
 */
function _withOwnSelfFacts(base) {
  if (!base || (base.lanTls && base.peer)) return base;
  try {
    const record = require('./machine-pool').selfRecordNow();
    return {
      ...base,
      ...(!base.lanTls && record.lanTls ? { lanTls: record.lanTls } : {}),
      ...(!base.peer && record.peer ? { peer: record.peer } : {}),
    };
  } catch {
    return base; // expected: an unready self record is no pin and no peer, never a fabricated one
  }
}

/** The raw own-entry read, before declaration enrichment (never cached). */
function _rawSelfMember() {
  if (typeof _deps.selfMember === 'function') {
    try { return _deps.selfMember(); } catch { /* expected: an unready own entry is no dial URL */ }
  }
  try {
    return { instanceId: _instanceId(), urls: require('./machine-pool').selfUrls() };
  } catch {
    return { instanceId: _instanceId(), urls: [] }; // expected: the pool module is not ready — refuse, never invent
  }
}

/** The member row this machine holds for one id, in the announcement's closed three-field shape. */
function _announcementMember(instanceId, fallbackUrl) {
  const rows = (_deps.db && typeof _deps.db.listMachineRows === 'function') ? (_deps.db.listMachineRows() || []) : [];
  const row = rows.find((entry) => String((entry && entry.instanceId) || '') === String(instanceId || ''));
  const urls = row ? _rowDialUrls(row) : [];
  return {
    instanceId: String(instanceId || ''),
    // The pin THIS machine
    // wrote for the joined member rides
    // the same announcement, so a hub that never ran the join heals without a re-pair. Omitted —
    // never `{}` — when the row holds none, so the closed three-field shape is unchanged for it. The
    // receiver re-validates the block and persists it (`lib/population-directory.js`), and the
    // authenticated pool channel is the only channel it may arrive on.
    ...(row && row.lanTls ? { lanTls: row.lanTls } : {}),
    urls: urls.length ? urls : [fallbackUrl].filter(Boolean),
    displayName: String((row && row.displayName) || ''),
  };
}

/**
 * The one bounded directory announcement after a local join, plus the honest
 * setup_required/pending/partial state it answers with. Never throws and never undoes the join.
 */
async function _announceJoinedMember(instanceId, fallbackUrl, headers) {
  const member = _announcementMember(instanceId, fallbackUrl);
  if (!member.urls.length) return _directory().directoryState('pending', 'directory_member_invalid');
  try {
    const result = await _directory().announceMembership({ member, headers: headers || {} });
    return _directory().directoryState(result.state, result.code);
  } catch (error) {
    return _directory().directoryState('pending', (error && error.code) || 'directory_transport_failed');
  }
}

/**
 * step 2 of the pairing — identity-probe the candidates until one names the id we
 * were told to expect. The probe is UNAUTHENTICATED — the box has issued this member nothing yet, and
 * no secret is presented while identity is in doubt. Module-local so the reach phase and its failure
 * ledger live in one place; the caller keeps the 409/502 answers, so every reply still goes through
 * the ONE wrapper. Returns the winner (the url the caller persists and dials the join under) or, when
 * nothing won, the mismatch to name and every typed refusal to rank.
 */
async function _probeCandidates({ dialOrder, pinByUrl, wantedId, attempt }) {
  let boxUrl = '';
  let boxInstanceId = '';
  // the pin the WINNING candidate was dialled under — '' unless it was a pinned LAN url.
  let boxPin = '';
  // The SPKI hash of the winning candidate's PROVEN leaf — '' unless the pinned
  // handshake presented one. Stored beside the fingerprint so a same-key re-issue never moves a pin.
  let boxSpki = '';
  let mismatched = '';
  // A candidate that cannot be pinned is a FAILED candidate, not a fatal error — the loop moves
  // on, and only an empty dial order is reported. Every failure is recorded with its typed code so
  // the final answer names the most specific refusal instead of a bare machine_unreachable.
  const failures = [];
  for (let i = 0; i < dialOrder.length; i += 1) {
    const candidate = dialOrder[i];
    // The reach step names the candidate being dialled (1-based: this one is now in flight).
    attempt.phase('reach', { index: i + 1, total: dialOrder.length, host: _hostOf(candidate) });
    const pin = pinByUrl.get(candidate) || '';
    const probe = await _probeInstanceId(candidate, pin);
    if (!probe.ok) {
      failures.push({ url: candidate, code: probe.code || 'machine_unreachable' });
      continue;
    }
    if (wantedId && probe.instanceId !== wantedId) {
      mismatched = probe.instanceId;
      continue;
    }
    boxUrl = candidate;
    boxInstanceId = probe.instanceId;
    // the pin is remembered ONLY when this winner is a pinned private-LAN `https` url
    // `pinFor` is the same predicate that accepted it during the dial.
    const row = _pinnedLanRow(candidate, pin);
    // `pinFor` answers the fingerprint STRING for this candidate's own origin (the
    // one shape it has — the KEY pin rides beside it as `spkiPinFor`), and the synthetic row above
    // carries only the fingerprint we dialled under, so this is the same predicate the dial accepted.
    const proven = row ? peerTransport.pinFor(candidate, row) : '';
    // Prefer the fingerprint the PROVEN handshake actually presented; fall back to
    // the dialled pin for a caller's own transport (no local socket to read).
    boxPin = proven ? (probe.presentedFingerprint || proven) : '';
    boxSpki = proven ? probe.presentedSpki : '';
    break;
  }
  return { boxUrl, boxInstanceId, boxPin, boxSpki, mismatched, failures };
}

/**
 * The MEMBER side of pairing. Steps 1-7 in the doc's order, with the doc's verbatim
 * error codes. The token minted here is handed to the box ONCE and never echoed, logged or stored
 * anywhere except lib/machine-pool.js's 0600 file.
 */
async function handleMachinesPair(req, res) {
  let body = {};
  let bodyParsed = true;
  try {
    body = await _deps.readJsonRequestBody(req);
  } catch {
    bodyParsed = false; // expected: an unparsable body carries no attemptId — refused 400 below
  }
  // the POST contract is UNCHANGED. It additionally accepts an optional `attemptId`
  // one that fails the registry's shape is IGNORED (the request proceeds untracked) and never a
  // refusal. Every request gets a handle, so the line can always be timed.
  const attempts = _attempts();
  const attempt = attempts.begin(body && body.attemptId) || attempts.untracked();
  attempt.phase('read');
  // ONE terminal record and ONE log line per POST, written in ONE place — the wrapper
  // every return path below goes through. The directory state maps to `'ok'` only when it really is
  // the success state; anything else (a pending/setup_required/partial announcement) is honest
  // `'pending'`, and an announce failure never turns the 201 into an error.
  let candidates = 0;
  const reply = (status, payload, dirState) => {
    attempt.end(status < 300 ? 'done' : ((payload && payload.error) || 'machine_pair_failed'), {
      directory: dirState ? (dirState.state === 'ok' ? 'ok' : 'pending') : null,
    });
    _logPairAttempt(attempt, candidates);
    return _send(res, status, payload);
  };
  if (!bodyParsed) return reply(400, { ok: false, error: 'invalid_json' });
  // 1. parse — a ctmpair1: container, the code + url pair the manual form collects, or a JOIN CODE.
  const parsed = machinePairing.decodePairingString(body && body.pairingString);
  const { code, split: joinSplit, error: joinError } = _joinCodeInput(body, parsed);
  if (joinError) return reply(400, { ok: false, error: joinError });
  const claimedId = parsed ? parsed.instanceId : '';
  // The caller may ASSERT the identity it is upgrading to. The assertion is what
  // makes the manual code+address path safe: the pool secret is handed over only after the address
  // has PROVED it is that identity, never to whatever happens to answer.
  const expectedId = String((body && body.expectedInstanceId) || '').trim();
  if (expectedId && claimedId && expectedId !== claimedId) {
    return reply(409, {
      ok: false,
      error: 'machine_identity_mismatch',
      detail: `string ${claimedId} != expected ${expectedId}`,
    });
  }
  const wantedId = expectedId || claimedId;
  const candidateList = [];
  if (!joinSplit && parsed) candidateList.push(...parsed.urls);
  if (body && body.url) candidateList.push(String(body.url).trim().replace(/\/+$/, ''));
  const seen = new Set();
  const dialOrder = candidateList.filter((url) => {
    if (!url || seen.has(url)) return false;
    seen.add(url);
    return true;
  });
  // only candidates from the decoded pairing string carry a pin (`f`), or one a join code's tag
  // proved; an unpinned private-LAN `https` url is refused by rather than dialled unverified.
  const pinByUrl = new Map();
  if (!joinSplit && parsed && parsed.fingerprint) {
    for (const url of parsed.urls) pinByUrl.set(url, parsed.fingerprint);
  }
  // A join code with NO typed address is found for us (browse, then sweep) and its ONE refusal decided here.
  const nearbyRefusal = await _resolveNearby(joinSplit, dialOrder, pinByUrl, code);
  if (nearbyRefusal) return reply(nearbyRefusal.status, { ok: false, error: nearbyRefusal.error });
  candidates = dialOrder.length;
  const joinRefusal = joinSplit ? await _pinJoinCode(joinSplit, dialOrder, pinByUrl) : ''; // '' = proven or no LAN candidate
  if (joinRefusal) return reply(joinRefusal === 'machine_unreachable' ? 502 : 409, { ok: false, error: joinRefusal });
  // Step 6 persists `boxUrl` (the winner below), so a phone-ingress candidate is refused HERE
  // before a code is spent and before the pool secret is minted — with the documented code. Dialling
  // it would fail on the box's own peer-credential refusal anyway; refusing early is the honest shape.
  if (dialOrder.some((candidate) => machineUrlIsPhoneIngress(candidate))) {
    return reply(400, { ok: false, error: MACHINE_URL_PHONE_INGRESS });
  }

  // Entering `reach` — the phase that dials candidates. Index 0 says no probe has started
  // yet; the host is the FIRST candidate's authority, never its path or query.
  attempt.phase('reach', { index: 0, total: dialOrder.length, host: _hostOf(dialOrder[0]) });
  // A repeat upgrade answered locally — no offer redeemed, no secret minted (see
  // _localUpgradeAck).: it still ASKS the target whether it holds our pool first, and a target
  // that answers 401/403 (or a foreign poolId) falls through to the fresh identity probe below.
  // It still retries the IDEMPOTENT directory announcement, so an explicit owner retry converges
  // without redeeming a code again.
  const alreadyAck = await _localUpgradeAck(expectedId, dialOrder);
  if (alreadyAck) {
    const dirState = await _announceJoinedMember(
      alreadyAck.machine.instanceId,
      alreadyAck.machine.url,
      _peerHeadersFor(alreadyAck.machine.instanceId),
    );
    return reply(201, { ...alreadyAck, directory: dirState }, dirState);
  }

  // 2. identity-probe the candidates until one names the id we were told to expect (_probeCandidates).
  //    The two answers below stay HERE: every return in this handler goes through the one wrapper.
  const { boxUrl, boxInstanceId, boxPin, boxSpki, mismatched, failures } = await _probeCandidates({
    dialOrder, pinByUrl, wantedId, attempt,
  });
  if (!boxUrl) {
    if (mismatched) {
      return reply(409, { ok: false, error: 'machine_identity_mismatch', detail: `manifest ${mismatched} != ${wantedId}` });
    }
    return reply(502, _allCandidatesFailedBody(failures));
  }

  await ready();
  const pool = _pool();
  const selfId = _instanceId();
  // 3. Build the BOUNDED membership set the box will store — this machine, the box, and at most
  //    the two owner-pinned roots that are verified registered pool members here — BEFORE anything is
  //    minted or handed over. Never _rosterMembers(): a whole-roster payload is exactly the fan-out
  //    this change removes. The SOURCE is required, and it comes from the live own-roster entry: a machine
  //    with no reachable own address cannot be dialled back by the box it is joining, so the pair is
  //    refused BY NAME here rather than spending a code and handing over the shared secret alongside a
  //    membership set that omits the source (or, worse, is empty).
  const joinSet = _joinDirectoryMembers({ boxInstanceId, boxUrl });
  if (!joinSet.ok) {
    return reply(409, {
      ok: false,
      error: joinSet.code || 'population_setup_required',
      reason: joinSet.reason || 'source_unreachable',
    });
  }
  // 4. mint the pool if this member has none yet.
  // `join` is the bounded push of the pool secret — the phase that dials the join POST below.
  attempt.phase('join');
  const token = await pool.ensurePool();
  const version = await pool.bumpRoster(selfId);

  // 5. hand the token to the box. NO Authorization header: the join is the PRE-AUTH act that
  //    establishes this member's credential on that box.
  const join = await _fetchJson(`${boxUrl}/api/machine-pairing/join`, {
    method: 'POST',
    headers: {}, timeoutMs: lqWiring.linkBudgetMs(boxInstanceId, PAIR_PUSH_TIMEOUT_MS, PAIR_PUSH_BUDGET), // Probed box id -> its RTO
    // The join is dialled under the SAME pin the probe proved, so the PRE-AUTH act that hands
    // over the pool secret is never written to an unverified LAN peer.
    pin: boxPin,
    body: {
      code: machinePairing.formatCode(code),
      token,
      version,
      members: joinSet.members,
      primary: { instanceId: selfId },
      populationProtocol: _directory().POPULATION_PROTOCOL,
    },
  });
  if (!join.ok) {
    // a pin refusal on the join itself is surfaced by NAME, never flattened to unreachable.
    if (join.code === TLS_PIN_MISSING || join.code === TLS_PIN_MISMATCH) {
      return reply(502, { ok: false, error: join.code });
    }
    const relayed = String((join.body && join.body.error) || '');
    if (relayed === 'pairing_code_invalid') return reply(410, { ok: false, error: 'pairing_code_invalid' });
    if (relayed === 'rate_limited') return reply(429, { ok: false, error: 'rate_limited' });
    if (relayed === 'pool_member_exists') return reply(409, { ok: false, error: 'pool_member_exists' });
    if (relayed === 'pool_token_invalid') return reply(400, { ok: false, error: 'pool_token_invalid' });
    return reply(502, { ok: false, error: 'machine_unreachable', detail: relayed || `http_${join.status}` });
  }

  // 6. record the box locally. url is the address we just PROVED reachable (the probe's winner) and
  // it leads the dial list; the box's own advertised URLs follow as fallbacks.
  //
  // the pin this join PROVED rides in exactly one block — `{fingerprint, spki?
  // urls:[boxUrl]}`, one pin per ORIGIN as `pinFor` reads it. `spki` is the PROVEN
  //    leaf's SPKI hash (from the handshake, never a field the peer sent), so a same-key re-issue
  //    keeps dialling. An advertised private-LAN `https` url this dialler holds NO pin for (the whole
  //    list, when the winner was not a pinned LAN url) can NEVER be dialled: `peerFetch` refuses it
  //    `machine_tls_pin_missing` before a socket opens, so storing it as a fallback only parks an
  //    address every later read has to re-refuse. Drop it here, keeping the pin rule exact — an
  //    advertised url `pinFor` DOES bless (the winner's own origin) is kept.
  const lanTls = boxPin ? { fingerprint: boxPin, ...(boxSpki ? { spki: boxSpki } : {}), urls: [boxUrl] } : null;
  const advertised = Array.isArray(join.body && join.body.urls)
    ? join.body.urls.map((url) => String(url || '')).filter((url) => url && url !== boxUrl && _advertisedUrlDialable(url, lanTls))
    : [];
  const boxUrls = [boxUrl, ...advertised];
  // `save` — the rows this member keeps for the box it just joined.
  attempt.phase('save');
  await _deps.db.upsertMachineRow({
    instanceId: boxInstanceId,
    displayName: String((join.body && join.body.displayName) || '').slice(0, 200),
    url: boxUrl,
    urls: boxUrls,
    // persist the pin the join PROVED — only a pinned private-LAN winner has one (never an
    // empty block: `pinFor` rejects `{fingerprint:'', urls:}`). The box's own `peer` block
    // (fill-empty-only — lib/machine-peer-key-fill.js) rides the same write.
    ...(lanTls ? { lanTls } : {}), ...(join.body && join.body.peer ? { peer: join.body.peer } : {}),
  });
  await pool.addMember(boxInstanceId);
  if (_deps.registry && typeof _deps.registry.noteRegistryChanged === 'function') _deps.registry.noteRegistryChanged();

  // 7. The whole-roster fan-out is GONE. ONE fixed-size announcement names ONE member (this box)
  //    and goes to the pinned primary, which relays the same row to its standby. An unconfigured
  //    population sends NOTHING and is reported by name — the pair is still locally joined, and the
  //    directory state is honest about it.
  // `announce` — the bounded directory announcement. A failure here stays a 201 and the attempt
  // ends `done` with `directory:'pending'` (the wrapper maps the state).
  attempt.phase('announce');
  const dirState = await _announceJoinedMember(boxInstanceId, boxUrl, _peerHeadersFor(boxInstanceId));
  // Never claim a complete configured membership that was not sent. A pinned root with no
  // verified registered pool row HERE is named rather than silently dropped — the list is bounded by
  // the two pinned roots, so it is not a roster.
  if (!joinSet.complete) {
    dirState.code = dirState.code || 'population_root_unavailable';
    dirState.roots = joinSet.missingRoots.slice(0, _directory().MAX_JOIN_MEMBERS);
  }
  return reply(201, {
    ok: true,
    machine: { instanceId: boxInstanceId, url: boxUrl, urls: boxUrls },
    directory: dirState,
  }, dirState);
}

/**
 * `GET /api/machines/nearby` — the owner-facing
 * read that names every `_ctm-join._tcp` advertisement this hub can see right now, so the owner can
 * see WHICH boxes are joinable before typing anything. Owner-only with admin scope, like the other
 * `/api/machines/*` routes, and deliberately NOT one of the LAN first-contact routes: it is an
 * ordinary authenticated read and is never served to a bare LAN socket.
 *
 * Every field it returns is a HINT: the handler dials nothing, trusts nothing and pins nothing.
 * `browse()` is contracted to answer `[]` on any backend failure, so a broken daemon yields an empty
 * list and the honest `discovery`/`backend` state rather than a 500.
 */
async function handleMachinesNearby(req, res) {
  const discovery = _discovery();
  let nearby = [];
  if (discovery.mdnsEnabled()) {
    try {
      nearby = await discovery.browse();
    } catch {
      nearby = []; // REPORT: browse() promises [] on every failure — a throw here is a backend bug, and an empty list is the honest answer
    }
  }
  return _send(res, 200, {
    ok: true,
    nearby: Array.isArray(nearby) ? nearby : [],
    discovery: discovery.discoveryState(),
    backend: discovery.detectBackend(),
  });
}

/**
 * Unregister a machine. A POOL member also rotates: the removed machine holds the shared
 * secret, so nothing but a new one keeps it out. A legacy env-token row holds no pool secret
 * and keeps the plain delete.
 *
 * A CONFIGURED pool member's removal is a PRIMARY-root operation — a bounded leaf does not know
 * every rotation recipient. Any other configured member refuses with the exact safe primary settings
 * origin/id BEFORE any delete or token change, and an unconfigured pool refuses by name too.
 */
/** Drop the removed row's keep-alive pinned agents. Never throws. */
function _dropPinnedAgentsFor(row) {
  if (!row) return;
  try {
    require('../peer-transport').dropPinnedAgentsForRow(row);
  } catch {
    /* expected: an undroppable pool closes on its own 60 s idle timer — the removal itself still proceeds */
  }
}

async function handleMachineRemove(req, res, url, params) {
  const instanceId = decodeURIComponent((params && (params['1'] || params.id)) || '');
  if (!instanceId) return _send(res, 400, { ok: false, error: 'machine_id_required' });
  const pool = _pool();
  const rows = _deps.db.listMachineRows() || [];
  // Low-connectivity: a removed machine's
  // keep-alive pinned sockets are closed with it (both branches below delete the row).
  _dropPinnedAgentsFor(rows.find((row) => row && row.instanceId === instanceId));
  if (!pool.hasPool() || !pool.isMember(instanceId)) {
    // The machine writes are DB-owner mutations (db.js's DB_OWNER_MUTATION_ACTIONS), so the
    // handle here is the owner-client Proxy and this call is a PROMISE. Await it before computing
    // removed — a synchronous read of the result would report "0 removed" for every real delete.
    const removed = await _deps.db.deleteMachineRow(instanceId);
    if (_deps.registry && typeof _deps.registry.noteRegistryChanged === 'function') _deps.registry.noteRegistryChanged();
    return _send(res, 200, { ok: true, removed: Number(removed) || 0 });
  }
  await ready();
  const selfId = _instanceId();
  // The removal of a CONFIGURED pool member needs the PRIMARY's fleet view. An unconfigured
  // population is named as such; a configured member that is not the primary is told exactly where
  // the owner must act — both BEFORE any local write.
  const configuration = _directory().currentConfiguration();
  if (!configuration.configured || !configuration.assignment) {
    return _send(res, 409, { ok: false, error: 'population_setup_required' });
  }
  const assignment = configuration.assignment;
  const role = _directory().roleFor(assignment, selfId);
  if (role !== 'primary') {
    const primaryId = assignment.coordinatorIds[0];
    return _send(res, 409, {
      ok: false,
      error: 'directory_owner_action_required',
      primary: { instanceId: primaryId, url: _directory().pinnedRootBase(primaryId) },
    });
  }
  // Capture the OLD credential headers BEFORE rotate. Every remaining member still holds the
  // old secret, so it is the only credential that can authenticate the rotation itself.
  const oldHeaders = new Map();
  for (const row of rows) {
    if (row.instanceId && row.instanceId !== instanceId) oldHeaders.set(row.instanceId, _peerHeadersFor(row.instanceId));
  }
  // The leaving member's row, captured BEFORE the row is deleted so we can
  // still dial it (its URL / instance id) while the old secret authenticates.
  const leavingRow = rows.find((row) => row && row.instanceId === instanceId) || null;
  const removed = await _deps.db.deleteMachineRow(instanceId);
  await pool.removeMember(instanceId);
  const version = await pool.bumpRoster(selfId);
  // The directory revision just moved (a member was removed) — the
  // ROOT nudges every member to re-read its directory NOW instead of waiting up to 300 s. Fire-and-forget
  // (the removal answer must not wait on a fan-out) and a no-op on every non-root; a member that already
  // took the DELTA below simply re-reads an ETag it holds.
  _directory().pokeMembers(Number((version && version.revision) || 0) || 0).catch(() => { /* expected: the fan-out reports each target's own refusal and never rejects */ });
  const roster = _rosterMembers();
  // A reach link is not pool membership, so no reach peer is a rotate target.
  const targets = roster.filter((member) => member.instanceId !== selfId && !_isReachLinked(member.instanceId));
  // The remaining members learn about the removal while the old secret still works. The
  // message is a CONSTANT one-id DELTA — O(N) requests x O(1) body — never a whole roster. The
  // result of EACH delta is recorded: a member that never took it still holds a directory row for a
  // machine that is gone, so a rotation ack alone must not be reported as complete membership
  // coherence (this loop used to drop the delta result on the floor).
  const rosterPending = [];
  for (const target of targets) {
    const delivered = await _postToTarget(
      target,
      '/api/pool/roster',
      { mode: 'delta', version, removed: [instanceId], upsert: [] },
      oldHeaders.get(target.instanceId),
    );
    if (!delivered.ok) rosterPending.push(target.instanceId);
  }
  // Then the secret itself changes — UNCONDITIONALLY, even when a delta above failed: a member
  // that did not take the removal must never keep the OLD secret valid after the owner removed a
  // machine that holds it. Each reachable member is told with the OLD credential.
  // BEFORE the rotation (while the leaving member can still authenticate with
  // the old secret) tell it to FORGET its pool-shared credentials, so a machine leaving the pool does
  // not keep sealed copies of every other machine's items. Best-effort: a member that cannot be reached
  // is `unreachable` — the removal still proceeds, and the member drops its pool items on its own
  // switch-off/forget or when it re-pairs.
  let credentialsForget = 'unreachable';
  try {
    if (leavingRow) {
      const forgot = await _postToTarget(leavingRow, '/api/pool/credentials/forget', {}, _peerHeadersFor(instanceId));
      credentialsForget = forgot && forgot.ok ? 'forgot' : 'unreachable'; // _postToTarget returns { ok, status, body }, never a bare boolean
    }
  } catch {
    /* expected: a forget that cannot be delivered is `unreachable`, never a failed removal */
  }
  // The hub ALSO drops every wrap addressed to the departing machine from its stored
  // envelopes. Best-effort and local: the retained wrap is already useless off-machine (each revision
  // uses a fresh content key), but says remove it. A primitive that cannot run never fails the removal.
  try {
    const credentials = _credentials();
    if (credentials && typeof credentials.forgetMemberWraps === 'function') credentials.forgetMemberWraps(instanceId);
  } catch {
    /* expected: a wrap-drop that cannot run must not fail the removal */
  }
  const newToken = await pool.rotate();
  const rotated = [];
  const unreachable = [];
  for (const target of targets) {
    const res = await _postToTarget(target, '/api/pool/rotate', { token: newToken }, oldHeaders.get(target.instanceId));
    // A target that already adopted this rotation out-of-band refuses the
    // pre-rotation credential with `403 pool_secret_stale` although it holds the new secret; one
    // re-dial with the NEW secret proves it converged, so it is `rotated`, not `unreachable`.
    const ok = res.ok || await _reDialRotateWithCurrentSecret(target, res, newToken);
    if (ok) rotated.push(target.instanceId);
    else unreachable.push(target.instanceId);
  }
  // A delta failure is a SECOND, independent reason a member is not coherent: union those ids into
  // `unreachable` (never claim every remaining member knows the removal) and name them exactly in the
  // bounded `rosterPending` list. Both lists are bounded by the roster — no roster BODY travels.
  for (const pendingId of rosterPending) {
    if (!unreachable.includes(pendingId)) unreachable.push(pendingId);
  }
  if (_deps.registry && typeof _deps.registry.noteRegistryChanged === 'function') _deps.registry.noteRegistryChanged();
  // an `unreachable` member was not told, which is no longer a lockout — it
  // still holds the previous secret, which this machine keeps accepting for the member-driven rotation
  // window (lib/machine-pool.js `rotationState()`), and it adopts the new one on its next sweep
  // (`GET /api/pool/rotation`). `unreachable` is "not told yet", not "must re-pair". `rotated` stays the
  // HONEST list of members that acked the new secret, and `state` is `partial` whenever ANY remaining
  // member missed either message.
  return _send(res, 200, {
    ok: true,
    removed: Number(removed) || 0,
    rotated,
    unreachable,
    rosterPending,
    credentials_forget: credentialsForget, // 'forgot' | 'unreachable'
    state: unreachable.length ? 'partial' : 'ok',
  });
}

module.exports = {
  configure,
  _resetForTests,
  ready,
  handleMachinesPair,
  handleMachineRemove,
  // `GET /api/machines/nearby` — the owner-facing list of visible join advertisements.
  // The ROUTE itself is registered beside the other `/api/machines/*` rows in
  // lib/api/machines/parts/02-handle-machine.js (with its auth row in lib/auth-rules/init/02.js).
  handleMachinesNearby,
  // The ONE registry the pair handler above writes and the GET route reads
  // (lib/api/machines/parts/02-handle-machine.js). Read through the module so both sides can never
  // disagree about which registry this process is tracking attempts in.
  machinePairAttempts: _attempts,
};
