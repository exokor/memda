'use strict';

// H's reach API
// the grant ADMIN surface (reached from H's own UI, on H's own loopback/tailnet ingress) and the
// one reach-facing probe a reaching machine may run over a link.
//
//   GET    /api/reach/grants        (admin, no step-up)  -> { ok, grants: PublicGrant[] }
//   POST   /api/reach/grants        (admin + step-up)    -> { ok, grant }   (mint; NO token)
//   DELETE /api/reach/grants/:id    (admin + step-up)    -> { ok } | 404 reach_grant_unknown
//   GET    /api/reach/hello         (read, reach-tagged) -> { ok, instanceId, displayName, scopes,
//                                                             expiresAt }
// POST /api/reach/offers (admin + step-up) -> { ok, code, expiresAt, url }
//   POST   /api/reach/join          (PRE-AUTH)           -> { ok, linkId, attachToken, peerInstanceId,
// peerName }
//
// AUTH. lib/auth-rules.js carries the four rows (lib/auth-rules.js's reach block). NONE of the
// three GRANT rows is tagged `reach`, so a reach principal is refused by authorize()'s branch
// with 403 `reach_not_allowed` before any handler here runs (the grant surface is not
// reachable THROUGH a link — H's owner mints from H, B never mints on H). `hello` is the one
// reach-tagged row (read).
//
// THE ONE PRE-AUTH ROUTE. `POST /api/reach/join` is registered with phase
// 'api-cloudflare', exactly like POST /api/machine-pairing/join, so server.js dispatches it BEFORE
// `_authorizeHttpRequest` and it carries NO row in lib/auth-rules.js: the reaching machine holds no
// credential of this one yet — the one-time code in the body IS the proof — so its defence is (a)
// possession of a live single-use code (lib/reach-offers.js) and (b) the `reach_join` rate-limit
// bucket in `_allowed`, keyed by remote address because there is no principal to key on.
//
// TOKEN HANDOVER. POST mints and answers the PUBLIC grant only. The token itself is kept in this
// module's memory, keyed by grantId, for path-M handover (`_takeMintedToken`); it is
// never written to disk on H (lib/reach-grants.js stores sha256(secret)) and never echoed to the
// caller that minted it — a UI that could re-read the token would defeat hash-at-rest.
//
// AUDIT. `wireAudit(server)` prepends ONE 'request' listener per listener server: a request that
// arrived on a reach link appends one row on the response's 'finish'. The query string is dropped
// from `path` on purpose — `?token=` is a credential source on H (server.js's getAuthToken) and an
// audit file is a much weaker place to leak a grant than a log line.

const { registerApiRoutes } = require('../api-router');
const { reachIngressOf } = require('../reach-ingress');
const { createAuditStore } = require('../hub-bridge-audit-store');
const { getGrantStore, GRANT_PREFIX, SCOPE_SETS, EXPIRY_KINDS } = require('../reach-grants');
const { getReachOffers } = require('../reach-offers');
// The peer handover legs' default transport (packages/shared/network/egress-proxy.js).
const { meshFetch } = require('@memda/shared/network/egress-proxy');
// The ONE dial ordering for a pool-bearer row (the handover carries the bearer).
const { bearerDialCandidates } = require('../member-dial-candidates');
// Body binding: the shared peer-control body reader + its failure mapper. The
// auth wall runs before any body is read, so it can only trust the DECLARED `content-digest`; a route
// that holds a PROVEN peer's bytes binds them to that digest here. A leaf module (node:fs/path/crypto
// +../data-dir only), so this edge adds no cycle and no db closure.
const { readPeerControlBody, peerBodyReadFailure } = require('../peer-sign');
// Low-connectivity: the handover leg's budget follows the peer's measured RTO
// (5 RTO, ceiling 30 s); PEER_DIAL_TIMEOUT_MS below stays the floor, so a LAN or flag-off dial is
// byte-identical to today.
const lqWiring = require('../link-quality-wiring');
// the placeholder-instance-id literal now lives in lib/reach-links.js — the leaf
// module both sites already load — and is re-exported below under its long-standing name (see
// module.exports). Importing it from here instead is what lib/machine-registry-reach.js used to do,
// which closed a dependency cycle: this file pulls in the api router and the grant store, so a
// registry READ reached the api layer through it (tools/dependency-lint.js).

// path C: the PRE-AUTH join's field caps. Every one of these arrives from a caller that
// holds nothing but a code, so each is bounded before it is compared, echoed or stored.
const MAX_INSTANCE_ID_LENGTH = 160;
const MAX_DISPLAY_NAME_LENGTH = 80;
const MAX_GRANT_TOKEN_LENGTH = 512;
const MAX_CODE_LENGTH = 64;
// The fallback `reach_join` bucket (see `_limiter()`): the same shape as lib/auth-rate-limit.js's
// `machine_pair` (per-minute refill + burst), sized for the ONE human act this route serves — an
// owner typing a code — with room for the code-then-retry loop, and never for a script.
const REACH_JOIN_LIMIT = { refillPerMinute: 30, burst: 20 };

let _deps = null;
let _registered = false;
let _ready = Promise.resolve();
// grantId -> token, for the ONE consumer that may hand it to B.
const _minted = new Map();

/**
 * @param {{store?: object, sendJsonResponse?: Function, readJsonRequestBody?: Function,
 *          selfIdentity?: () => {instanceId: string, displayName: string}, now?: () => number,
 *          dataDir?: string, warn?: Function}} [deps]
 */
function configure(deps = {}) {
  _deps = {
    store: deps.store || null,
    sendJsonResponse: typeof deps.sendJsonResponse === 'function' ? deps.sendJsonResponse : null,
    readJsonRequestBody: typeof deps.readJsonRequestBody === 'function' ? deps.readJsonRequestBody : null,
    selfIdentity: typeof deps.selfIdentity === 'function' ? deps.selfIdentity : null,
    now: typeof deps.now === 'function' ? deps.now : () => Date.now(),
    dataDir: deps.dataDir ? String(deps.dataDir) : '',
    warn: typeof deps.warn === 'function' ? deps.warn : (message) => console.warn(message),
    // The path-M handover's three seams — the hub machine registry's db handle, the outbound
    // fetch, and (tests only) the B-side link store + the dialer itself.
    db: deps.db || null,
    fetchImpl: typeof deps.fetchImpl === 'function' ? deps.fetchImpl : null,
    linkStore: deps.linkStore || null,
    dialer: deps.dialer || null,
    random: typeof deps.random === 'function' ? deps.random : null,
    setTimeout: typeof deps.setTimeout === 'function' ? deps.setTimeout : null,
    clearTimeout: typeof deps.clearTimeout === 'function' ? deps.clearTimeout : null,
    WebSocketImpl: typeof deps.WebSocketImpl === 'function' ? deps.WebSocketImpl : null,
    serveLink: typeof deps.serveLink === 'function' ? deps.serveLink : null,
    logger: deps.logger || null,
    // Path C's seams — this machine's own dial URLs (lib/api/machine-pool.js `selfUrls`, the
    // SAME source the pairing-code dialog advertises), the reach-code store, and the pre-auth
    // rate-limit pair (lib/api/machine-pairing.js's own `_allowed` shape).
    selfUrls: typeof deps.selfUrls === 'function' ? deps.selfUrls : null,
    reachOffers: deps.reachOffers || null,
    rateLimit: typeof deps.rateLimit === 'function' ? deps.rateLimit : null,
    remoteIp: typeof deps.remoteIp === 'function' ? deps.remoteIp : null,
  };
  return _deps;
}

function _store() {
  return (_deps && _deps.store) || getGrantStore();
}

// B's reach-code store (lib/reach-offers.js), the in-memory authority path C redeems
// against. Lazy like every other seam here, so an H-only process never pays for it.
function _offers() {
  return (_deps && _deps.reachOffers) || getReachOffers();
}

// B's link store (lib/reach-links.js). On H nothing is ever created here, so an H process
// only ever answers an empty list — the module is loaded lazily for exactly that reason.
let _linkStore = null;
function _links() {
  if (_deps && _deps.linkStore) return _deps.linkStore;
  if (!_linkStore) _linkStore = require('../reach-links').getLinkStore();
  return _linkStore;
}

// The dialer. One per process, built on first use so a unit test that never boots pays
// nothing; `httpServer` is the main TCP listener, whose 'connection'/'request' events serve the
// reach link (lib/reach-ingress.js serveLink emits reach connections into it).
let _dialerSingleton = null;
// The listener the dialer emits reach connections into — set by boot() from getHttpServer()[0].
let _dialerHttpServer = null;
function _dialer() {
  if (_deps && _deps.dialer) return _deps.dialer;
  if (!_dialerSingleton) {
    const { createReachDialer } = require('../reach-dialer');
    _dialerSingleton = createReachDialer({
      grants: _store(),
      httpServer: (_deps && _deps.httpServer) || _dialerHttpServer || null,
      now: _deps && _deps.now,
      random: _deps && _deps.random,
      setTimeout: _deps && _deps.setTimeout,
      clearTimeout: _deps && _deps.clearTimeout,
      WebSocketImpl: _deps && _deps.WebSocketImpl,
      serveLink: _deps && _deps.serveLink,
      logger: _deps && _deps.logger,
    });
  }
  return _dialerSingleton;
}

/** Test seam: drop the module singletons so a test can point CTM_DATA_DIR at a temp dir first. */
function _resetReachApiForTests() {
  _linkStore = null;
  _dialerSingleton = null;
  _fallbackLimiter = null;
  _minted.clear();
  _wsAuditAt.clear();
  _refusals.clear();
}

function _now() {
  return Number((_deps && _deps.now ? _deps.now() : Date.now())) || 0;
}

function _send(res, status, payload) {
  if (_deps && _deps.sendJsonResponse) return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * The server's own body reader (server.js `readJsonRequestBody`, byte for byte) — the fallback for
 * the production boot, which injects `selfIdentity` ONLY (see boot() and server/init/13.js) and so
 * leaves this dep at its default. A route that reads a body must work in that configuration; a DI
 * caller (a test) can still inject its own reader through `configure()`.
 */
function _defaultReadJson(req, { limitBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > limitBytes) {
        tooLarge = true;
        chunks.length = 0;
        return; // keep draining: a 413 sent with unread body bytes closes with RST and the client sees EPIPE
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('request_body_too_large'));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

async function _readJson(req) {
  if (_deps && _deps.readJsonRequestBody) return _deps.readJsonRequestBody(req);
  return _defaultReadJson(req);
}

/** The boot load's promise — a mutating handler awaits it rather than racing a load in flight. */
function ready() {
  return _ready;
}

/**
 * The instance id + display name, from the SAME source lib/instance-manifest.js publishes (the
 * machine-self cache is passed IN, exactly as server.js's manifest build passes it, so the builder
 * stays pure and never reads the DB).
 *
 * Exported as the FALLBACK the production boot composes against: server/init/13.js's injected
 * `selfIdentity` keeps THIS instanceId (existing links pin on it) and replaces only the display
 * name with the server's canonical manifest build — this bare build has no `HOSTNAME` to fall back
 * on (the raw env of a systemd/launchd box carries none) and would advertise the literal
 * "Local CTM".
 */
function _defaultSelfIdentity() {
  try {
    const manifest = require('../instance-manifest').buildInstanceManifest({
      machineSelf: require('../machine-self').current(),
    });
    return {
      instanceId: String((manifest && manifest.instanceId) || ''),
      displayName: String((manifest && manifest.executionHost && manifest.executionHost.displayName) || ''),
    };
  } catch {
    return { instanceId: '', displayName: '' }; // expected: a failed manifest build answers an empty identity, never a 500
  }
}

function _selfIdentity() {
  return (_deps && _deps.selfIdentity) ? _deps.selfIdentity() : _defaultSelfIdentity();
}

/**
 * path C step 1: the address B shows its owner, which the owner then types into H. It is
 * the SAME list the pairing-code dialog advertises — lib/api/machine-pool.js's `selfUrls()` (every dialable non-internal IPv4, then this machine's public origin) — so "the address on the
 * pairing screen" and "the address on the reach screen" can never be two different machines.
 * Lazy, because server.js's reach boot injects `selfIdentity` only (see boot()) and
 * lib/api/machine-pool.js is configured elsewhere; an unready accessor answers [] and the operator
 * types the address by hand.
 */
function _selfUrls() {
  try {
    const urls = _deps && _deps.selfUrls ? _deps.selfUrls() : require('./machine-pool').selfUrls();
    return Array.isArray(urls) ? urls.map((u) => String(u || '').trim()).filter(Boolean) : [];
  } catch {
    return []; // expected: the URL getter is optional/unready — an empty list is truthful, never a 500
  }
}

// The PRE-AUTH limiter (the shape of lib/api/machine-pairing.js's `_allowed`).
//
// MIRRORED SEAM: an injected `rateLimit(kind, key)` is preferred, exactly as server.js's
// machine-pairing block injects its own singleton. NOTE for whoever wires this module into server.js
// later: the server's AuthRateLimiter falls back to its `default` bucket (600/min) for a kind it does
// not know, so that wiring must pass `limits: { reach_join: REACH_JOIN_LIMIT }`.
//
// FALLBACK, forced by how this module boots: server.js calls `reach.boot({ getHttpServer })` with no
// deps (line ~51878) and this change may not touch server.js, so with nothing injected the bucket is
// this module's own AuthRateLimiter. No timer is created either way — every bucket refills off
// elapsed time (`AuthRateLimiter.check(kind, key, atMs = Date.now())`).
let _fallbackLimiter = null;
function _limiter() {
  if (!_fallbackLimiter) {
    const { AuthRateLimiter } = require('../auth-rate-limit');
    _fallbackLimiter = new AuthRateLimiter({ limits: { reach_join: REACH_JOIN_LIMIT } });
  }
  return _fallbackLimiter;
}

function _remoteIp(req) {
  if (_deps && typeof _deps.remoteIp === 'function') return String(_deps.remoteIp(req) || '');
  try {
    // The server's own reader (`_remoteIpFromReq` is a one-line forward to it), never re-derived here.
    return String(require('../transport-security').requestClientIp(req) || '');
  } catch {
    return ''; // expected: an unreadable peer address keys the shared 'anonymous' bucket, never a throw
  }
}

/** The pre-auth defence `/api/reach/join` shares with its machine-pairing counterpart. */
function _allowed(req) {
  const key = _remoteIp(req) || 'anonymous';
  const decision = _deps && typeof _deps.rateLimit === 'function'
    ? _deps.rateLimit('reach_join', key)
    : _limiter().check('reach_join', key);
  return !!(decision && decision.ok);
}

// ---------------------------------------------------------------------------------------------
// Path M: mint on H, then hand the attach token to B over the pool peer leg.
// ---------------------------------------------------------------------------------------------

// One dial attempt's budget (production's /api/machines probe uses 5 s; a handover also writes a
// file on B, so it gets the box-budget 10 s).: the constant is the floor the measured peer's
// RTO may stretch (5 RTO, ceiling 30 s).
const PEER_DIAL_TIMEOUT_MS = 10_000;
const PEER_DIAL_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });

function _fetchImpl() {
  if (_deps && _deps.fetchImpl) return _deps.fetchImpl;
  // The peer handover legs dial a mesh address, so the default transport is
  // `meshFetch` — the global `fetch` with no active env proxy (today's behaviour), `directFetch`
  // once one is. An injected `deps.fetchImpl` is untouched.
  return typeof fetch === 'function' ? meshFetch : null;
}

/**
 * The peer's dial URLs, in order — the ONE order `bearerDialCandidates` gives.
 * Returns null when this hub has no row for that instance.
 */
function _peerDialUrls(instanceId) {
  try {
    const registry = require('../machine-registry');
    // The server's own db module (packages/ctm/db.js), which owns `listMachineRows` — the
    // production boot passes no deps here, so this is the one handle lib/machine-registry.js needs.
    const db = (_deps && _deps.db) || require('../../db');
    const listed = registry.listMachines({ db }) || {};
    const row = (listed.machines || []).find((machine) => String(machine.instanceId || '') === String(instanceId || ''));
    if (!row) return null;
    return bearerDialCandidates(row).map((candidate) => candidate.url);
  } catch {
    return null; // expected: an unreadable registry is "unknown peer", never a 500
  }
}

/**
 * The handover. The grant was already minted (and its raw token parked by handleGrantsMint) — this
 * asks B to create the link, then stores B's attach token + dial urls on the grant and kicks the
 * dialer. Any failure revokes the minted grant: a grant with no link is a credential nobody can use.
 *
 * @returns {Promise<{ok: true}|{ok: false, status: number, code: string, detail?: string}>}
 */
async function _completeHandover(grantId, peerInstanceId) {
  const store = _store();
  const token = _takeMintedToken(grantId);
  if (!token) return { ok: false, status: 409, code: 'reach_grant_token_missing' };
  const urls = _peerDialUrls(peerInstanceId);
  if (urls === null) return { ok: false, status: 404, code: 'reach_peer_unknown' };
  if (!urls.length) return { ok: false, status: 404, code: 'reach_peer_unknown', detail: 'no_dial_url' };

  // The same credential lib/machine-registry.js dials this peer with: the shared pool bearer when
  // this hub and B share a pool, the legacy env peer bearer otherwise.
  let headers = null;
  try {
    headers = require('../remote-machine-create').buildPeerControlHeaders(process.env, { instanceId: peerInstanceId });
  } catch {
    headers = null;
  }
  if (!headers) return { ok: false, status: 502, code: 'reach_peer_refused', detail: 'peer_credential_missing' };

  const fetchImpl = _fetchImpl();
  if (!fetchImpl) return { ok: false, status: 502, code: 'reach_peer_refused', detail: 'fetch_unavailable' };

  const self = _selfIdentity();
  const body = JSON.stringify({
    grantorInstanceId: self.instanceId,
    grantorName: self.displayName,
    grantToken: token,
  });
  let detail = '';
  // The handover leg's budget follows the peer's measured RTO; the constant is the floor.
  const peerDialTimeoutMs = lqWiring.linkBudgetMs(peerInstanceId, PEER_DIAL_TIMEOUT_MS, PEER_DIAL_BUDGET);
  for (const base of urls) {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(peerDialTimeoutMs)
      : undefined;
    try {
      const attachUrl = `${base}/api/reach/links`;
      // This handover dials `meshFetch` directly (not lib/peer-transport.js's
      // seam), so the peer-control request is signed here, over its exact method/path/bytes.
      const signedHeaders = require('../peer-sign')
        .signOutboundPeerHeaders({ url: attachUrl, method: 'POST', headers, body }).headers;
      const response = await fetchImpl(attachUrl, {
        method: 'POST',
        headers: { ...signedHeaders, 'content-type': 'application/json' },
        body,
        ...(signal ? { signal } : {}),
      });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON refusal body
      if (response.status === 200 && json && json.ok && json.attachToken) {
        store.setAttach(grantId, { attachToken: String(json.attachToken), urls });
        await store.flush();
        _dialer().kick(grantId);
        return { ok: true };
      }
      detail = String((json && (json.error || json.code)) || `http_${response.status}`);
    } catch (error) {
      detail = String((error && error.cause && error.cause.code) || (error && error.code) || (error && error.message) || 'unreachable');
    }
  }
  store.revoke(grantId);
  await store.flush();
  return { ok: false, status: 502, code: 'reach_peer_refused', detail };
}

function _publicGrant(grantId) {
  return _store().list().find((row) => row.grantId === String(grantId || '')) || null;
}

/**
 * path C's URL check. `url` is where H was TOLD to dial, typed by hand off B's screen, so
 * it is untrusted input that becomes an outbound request: http/https only, no embedded credentials
 * (`http://user:pass@host` is a request-splitting / log-leak shape with no use here), and a host that
 * is actually there. Returns the normalized base URL (no trailing slash) or ''.
 */
function _normalizePeerUrl(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return '';
  let parsed = null;
  try {
    parsed = new URL(text);
  } catch {
    return ''; // expected: a hand-typed address is often malformed — that is a 400, never a throw
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  if (!parsed.hostname) return '';
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * path C's handover — the pool-free twin of `_completeHandover` above. H has already
 * minted the grant (with a PLACEHOLDER peer: nobody has told it who B is yet) and holds B's address
 * and the one-time code the owner read off B's screen. This dials B's PRE-AUTH `POST /api/reach/join`
 * with NO credential at all — the code in the body IS the proof — and on success learns B's identity
 * from B's own response, which is the only trustworthy source for it.
 *
 * Any failure REVOKES the minted grant: a grant with no link is a credential nobody can use, and
 * leaving it live would show the owner a grant they cannot explain. The peer's own verdict (4xx) is
 * passed through verbatim so the dialog can say what B said — `pairing_code_invalid` is the ordinary
 * case of a mistyped code — while a transport failure is this side's 502 `reach_peer_unreachable`.
 *
 * @returns {Promise<{ok: true}|{ok: false, status: number, code: string, detail?: string}>}
 */
async function _completeCodeHandover(grantId, token, url, code) {
  const store = _store();
  const fetchImpl = _fetchImpl();
  if (!fetchImpl) return { ok: false, status: 502, code: 'reach_peer_unreachable', detail: 'fetch_unavailable' };
  const self = _selfIdentity();
  const body = JSON.stringify({
    code: String(code || ''),
    grantorInstanceId: self.instanceId,
    grantorName: self.displayName,
    grantToken: token,
  });
  let detail = '';
  try {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(PEER_DIAL_TIMEOUT_MS)
      : undefined;
    const response = await fetchImpl(`${url}/api/reach/join`, {
      method: 'POST',
      // NO auth header: `/api/reach/join` is pre-auth by design (see its header), and sending this
      // machine's bearer to an address an operator typed would hand H's own credential to whatever
      // is listening there.
      headers: { 'content-type': 'application/json' },
      body,
      ...(signal ? { signal } : {}),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON refusal body
    if (response.status === 200 && json && json.ok && json.attachToken) {
      // B names itself; H records that, then the attach token and the address it just proved.
      store.setPeer(grantId, {
        peerInstanceId: String(json.peerInstanceId || ''),
        peerName: String(json.peerName || ''),
      });
      store.setAttach(grantId, { attachToken: String(json.attachToken), urls: [url] });
      await store.flush();
      _dialer().kick(grantId);
      return { ok: true };
    }
    // B's own verdict (a spent/unknown code, a malformed body, a rate limit): pass it through.
    if (response.status >= 400 && response.status < 500 && json && json.error) {
      store.revoke(grantId);
      await store.flush();
      return { ok: false, status: Number(response.status), code: String(json.error), detail: String(json.detail || '') };
    }
    detail = String((json && (json.error || json.code)) || `http_${response.status}`);
  } catch (error) {
    detail = String((error && error.cause && error.cause.code) || (error && error.code) || (error && error.message) || 'unreachable');
  }
  store.revoke(grantId);
  await store.flush();
  return { ok: false, status: 502, code: 'reach_peer_unreachable', detail };
}

function _badRequest(res, detail) {
  return _send(res, 400, { ok: false, error: 'reach_bad_request', detail });
}

/**
 * the grant list — public rows only (no secret hash, no attach token, no bearer), plus the
 * dialer's per-grant link state (`connecting`/`connected`/`backoff`/`orphaned`), which is where the
 * owner reads "is the link up".
 */
async function handleGrantsList(req, res) {
  await ready();
  let dialer = [];
  try {
    dialer = _dialer().status();
  } catch {
    dialer = []; // expected: status is diagnostics — it never fails a read
  }
  return _send(res, 200, { ok: true, grants: _store().list(), dialer, refusals: refusalCounts() });
}

/**
 * path M: mint a grant for a peer machine, then complete the handover — ask B to create
 * the link, store B's attach token, and kick the dialer. The body is validated against the two enums
 * before the store is touched (so a typo can never mint a scope the store does not have); the
 * response carries the public grant and NOT the token or the attach token.
 *
 * path C rides the same route: `{url, code, scope, expiry}` with NO peerInstanceId. That is a
 * DIFFERENT act — H is the outbound-only machine, B is not in any pool, and the only thing that
 * establishes the relationship is the one-time code the owner read off B's screen — so it mints with
 * a placeholder peer and goes to `_completeCodeHandover` instead (see there). The two are told apart
 * by `peerInstanceId` alone, and a body with neither is the 400 it always was.
 */
async function handleGrantsMint(req, res) {
  await ready();
  let body = null;
  try {
    body = await _readJson(req);
  } catch {
    return _badRequest(res, 'invalid_json');
  }
  const source = body && typeof body === 'object' ? body : {};
  const peerInstanceId = String(source.peerInstanceId || '').trim();
  const peerName = String(source.peerName || '').trim().slice(0, 80);
  const scope = String(source.scope || '');
  const expiry = String(source.expiry || 'never');
  const url = _normalizePeerUrl(source.url);
  const code = String(source.code || '').trim();
  // Path C's own required fields (`url`/`code`) are checked FIRST, before the shared enums, so a
  // mistyped address is a 400 that names the address and never a mint-then-502 that burns nothing.
  if (!peerInstanceId && !url) return _badRequest(res, 'peer_instance_id_required');
  if (!peerInstanceId && !code) return _badRequest(res, 'code_required');
  if (!Object.prototype.hasOwnProperty.call(SCOPE_SETS, scope)) return _badRequest(res, 'scope');
  if (!EXPIRY_KINDS.includes(expiry)) return _badRequest(res, 'expiry');
  const store = _store();
  let minted = null;
  try {
    // Path C mints with the peer UNKNOWN — B names itself in its reply (see _completeCodeHandover).
    minted = store.mint({ peerInstanceId, peerName, scope, expiry });
  } catch (error) {
    // Unreachable from HTTP (the three checks above mirror mint()'s guards); a programming error
    // is reported, not swallowed into a 500 that hides the cause.
    if (_deps && _deps.warn) _deps.warn(`[reach] mint rejected: ${error?.message || error}`);
    return _badRequest(res, 'mint_failed');
  }
  if (!peerInstanceId) {
    // Path C: the token is used here and now, so it is never parked in `_minted` (that map exists
    // only for path M's separate handover step).
    await store.flush();
    const handover = await _completeCodeHandover(minted.grantId, minted.token, url, code);
    if (!handover.ok) {
      return _send(res, handover.status, { ok: false, error: handover.code, detail: handover.detail || '' });
    }
    return _send(res, 200, { ok: true, grant: _publicGrant(minted.grantId) });
  }
  _minted.set(minted.grantId, minted.token);
  await store.flush();
  const handover = await _completeHandover(minted.grantId, peerInstanceId);
  if (!handover.ok) {
    return _send(res, handover.status, { ok: false, error: handover.code, detail: handover.detail || '' });
  }
  return _send(res, 200, { ok: true, grant: _publicGrant(minted.grantId) });
}

/**
 * Revoke. The grant stops verifying in this same tick (lib/reach-grants.js, in memory) and the
 * live link is closed with 4403 — B reads that code and forgets the link and its grant token.
 */
async function handleGrantsRevoke(req, res, url, params) {
  await ready();
  const grantId = String((params && (params['1'] || params.grantId)) || '');
  if (!grantId) return _badRequest(res, 'grant_id_required');
  const store = _store();
  if (!store.revoke(grantId)) return _send(res, 404, { ok: false, error: 'reach_grant_unknown' });
  _minted.delete(grantId);
  try {
    _dialer().close(grantId, 4403, 'reach_revoked');
  } catch { /* expected: no live loop is the normal case for a grant that never dialed */ }
  await store.flush();
  return _send(res, 200, { ok: true });
}

// ---------------------------------------------------------------------------------------------
// B side: the link surface. Written by H over the pool peer leg, read by B's own UI.
// ---------------------------------------------------------------------------------------------

/**
 * An instance id built from the FALLBACK hostname
 * is a placeholder, never a real machine — the one thing `handleLinksCreate` refuses to file a pool
 * link under.
 *
 * The literal itself lives in lib/reach-links.js and is imported at the top of this file: the
 * registry read (`lib/machine-registry-reach.js` appendLinkOnlyMachines) reuses it from there, so
 * neither of the two pruning sites pulls in this module's api-router/grant-store surface — and
 * neither re-spells the shape. The check stays deliberately NARROW: it refuses only the fallback, never
 * a real member id that this hub happens to hold no registry row for yet (the designed path-M join and
 * the pool uplink legitimately arrive before the row exists — a known-row check would break that flow).
 */

/**
 * (the RECEIVER
 * half): file a pool peer's DECLARED box identity into `pool_box_ids`, under the id its credential
 * PROVES.
 *
 * `instanceId` MUST be the authenticated `auth.peerInstanceId`; a body-supplied id is never trusted.
 * The caller has already refused a body id that disagrees (403 `reach_link_peer_mismatch`), but the
 * contract lives here so a future caller cannot pass the wrong one by accident — and a test can pin it.
 *
 * Best-effort by design: a pre- boot (no `pool_box_ids`), a closed handle or a malformed value
 * must never fail the link create that carried the declaration — the member re-declares on its next
 * tick. Exported (like every other seam in this module) so the route test can drive it directly.
 */
function recordPeerBoxDeclaration(core, instanceId, source, nowMs) {
  const id = String(instanceId || '').trim();
  const boxUuid = String((source && source.boxUuid) || '').trim();
  if (!core || !id || !boxUuid) return { recorded: false, reason: 'not_applicable' };
  try {
    const boxIdentity = require('../box-identity');
    const written = boxIdentity.recordDeclaredBoxId(core, { instanceId: id, boxUuid, nowMs });
    // One declaration can resolve prior ids of the same box (the alias ledger), exactly as the
    // coordinator boot does — best-effort, same handle, same transaction boundary as the record.
    boxIdentity.propagateAliasProofs(core, { nowMs });
    return written || { recorded: false, reason: 'refused' };
  } catch (error) {
    // expected: a pre- boot / an absent or closed core handle — the declaration is best-effort
    // the member re-declares on its 30 s tick, and a failure here must never fail the link create.
    if (_deps && typeof _deps.warn === 'function') {
      _deps.warn(`reach: box declaration not filed for ${id}: ${(error && error.message) || 'unknown'}`);
    }
    return { recorded: false, reason: 'error' };
  }
}

/**
 * The core.db handle the box→instance ledger lives on (`lib/db-domain-tables.js` classes
 * `pool_box_ids` as `core`). The production boot passes no `db` dep, so this is the server's own db
 * module (packages/ctm/db.js) — reused here, not invented: `_peerDialUrls` reads the same handle.
 */
function _coreDb() {
  try {
    const db = (_deps && _deps.db) || require('../../db');
    return db && typeof db.getDomainDb === 'function' ? db.getDomainDb('core') : null;
  } catch {
    // expected: a dependency-free load (the route-golden generator runs with no node_modules) has no
    // db module at all — there is nothing to file, and the link create must still work.
    return null;
  }
}

/**
 * H asks B to create (or replace) a link for H. The caller is authenticated as a POOL peer
 * principal — `auth.source === 'machine-pool'` with `auth.peerInstanceId` — and may only create a
 * link for ITSELF: the grantor named in the body must be the peer the credential proves. (A reach
 * principal carries `reachPeerInstanceId` and never `peerInstanceId` — — so a link can never be
 * created through another link.)
 *
 * adds the fallback-id check: a self-asserted id built from the `unknown-host` fallback is refused
 * 409 `reach_link_peer_unknown` and files nothing. Filing it is how a placeholder became an
 * invisible link that two members then collided on; a real id with no row yet is still
 * filed, exactly as before.
 *
 * adds the box-identity declaration: the same authenticated payload may carry `boxUuid`, which is
 * filed under `peerInstanceId` (never a body id) by `recordPeerBoxDeclaration` below.
 */
async function handleLinksCreate(req, res) {
  await ready();
  const auth = (req && (req.ctmAuth || req.auth)) || null;
  const peerInstanceId = String((auth && auth.peerInstanceId) || '');
  // narrow: the POOL PEER leg — the pool credential whose `peerInstanceId` names
  // the grantor; the env bearer and the uplink credential are deliberately refused here.
  if (!auth || auth.source !== 'machine-pool' || !peerInstanceId) {
    return _send(res, 403, { ok: false, error: 'reach_link_peer_required' });
  }
  let body = null;
  try {
    // Body binding: the auth wall proves the request from the DECLARED
    // `content-digest` (a covered component), so a signature over bytes the caller did not send still
    // proves. `readPeerControlBody` binds the bytes on the wire for a PROVEN, readable peer and falls
    // back to this module's own reader for every other caller, so nothing else changes. A mismatch is
    // the proof's 401 `peer_digest_mismatch`; other read failures keep the 400 `invalid_json` sent here.
    body = await readPeerControlBody(req, _readJson);
  } catch (error) {
    const failure = peerBodyReadFailure(error);
    return _send(res, failure.status, { ok: false, error: failure.error });
  }
  const source = body && typeof body === 'object' ? body : {};
  const grantorInstanceId = String(source.grantorInstanceId || '').trim();
  if (!grantorInstanceId) return _badRequest(res, 'grantor_instance_id_required');
  if (grantorInstanceId !== peerInstanceId) {
    return _send(res, 403, { ok: false, error: 'reach_link_peer_mismatch' });
  }
  // The member's declared box identity rides this peer-authenticated
  // payload. Filed under the AUTHENTICATED `peerInstanceId` — never `grantorInstanceId`/a body id —
  // and only when the peer actually sent one. Best-effort: see recordPeerBoxDeclaration.
  if (source.boxUuid) {
    recordPeerBoxDeclaration(_coreDb(), peerInstanceId, source, _deps && typeof _deps.now === 'function' ? _deps.now() : Date.now());
  }
  // Never file a link under the env-derived placeholder id. Nothing is created on the refusal
  // the member retries on its 30 s tick once its real id is wired, and a wiring regression
  // fails loudly instead of silently becoming an unreachable row.
  // Lazy: lib/reach-links.js loads `ws`, and this module is loaded dependency-free by the route-golden
  // generator (tools/capability-manifest-digest.js --write runs in a landing tree with no node_modules).
  if (require('../reach-links').FALLBACK_INSTANCE_ID_RE.test(grantorInstanceId)) {
    return _send(res, 409, { ok: false, error: 'reach_link_peer_unknown' });
  }
  const links = _links();
  const created = links.create({
    grantorInstanceId,
    grantorName: String(source.grantorName || '').trim().slice(0, 80),
    grantToken: String(source.grantToken || ''),
  });
  await links.flush();
  // The attach token leaves this process exactly once, here: only its sha256 is stored.
  return _send(res, 200, { ok: true, linkId: created.linkId, attachToken: created.attachToken });
}

/** B's own list — public rows only (never the attach hash, never the grant token). */
async function handleLinksList(req, res) {
  await ready();
  return _send(res, 200, { ok: true, links: _links().list() });
}

/** Forget an existing link (B's UI, or the peer that owns it). */
async function handleLinksForget(req, res, url, params) {
  await ready();
  const linkId = String((params && (params['1'] || params.linkId)) || '');
  if (!linkId) return _badRequest(res, 'link_id_required');
  const links = _links();
  if (!links.get(linkId)) return _send(res, 404, { ok: false, error: 'reach_link_unknown' });
  links.forget(linkId);
  await links.flush();
  return _send(res, 200, { ok: true });
}

// ---------------------------------------------------------------------------------------------
// path C: the ONE-TIME CODE. B mints it, shows it, and redeems it once — the whole
// relationship between two machines that share no pool. Store: lib/reach-offers.js (in memory, hashes
// only, burned on the fifth wrong guess).
// ---------------------------------------------------------------------------------------------

/**
 * path C step 1: show a code. `url` is this machine's best address for the OTHER side to type
 * lib/api/machine-pool.js's `selfUrls`, the same source the pairing-code dialog advertises
 * so the operator reads one screen and types into the other. The code itself is returned exactly once
 * (its sha256 is all B keeps), and nothing about it is logged.
 *
 * 200, not the pairing offer's 201: every other answer in this module is a 200 JSON body, and this is
 * a body the page renders rather than a resource it addresses.
 */
async function handleOffers(req, res) {
  const urls = _selfUrls();
  const offer = _offers().mint();
  return _send(res, 200, { ok: true, code: offer.code, expiresAt: offer.expiresAt, url: urls[0] || '' });
}

/**
 * path C step 4, PRE-AUTH (see the file header): the machine that wants to reach this one posts
 * the code its owner read off this screen, plus the grant token it minted for itself. There is no
 * principal here — the CODE is the proof — so the defence is the one-time code (single use, ten
 * minutes, five wrong guesses burn every live offer) plus the `reach_join` bucket in `_allowed`.
 *
 * Field validation happens BEFORE the redeem, so a malformed body can never spend a live code; and it
 * is deliberately loose about the code's SPELLING (any non-empty string up to MAX_CODE_LENGTH) so that
 * a wrong code is a 403 `pairing_code_invalid` counted by the store's burn — never a 400 that lets a
 * guess escape the counter.
 */
async function handleJoin(req, res) {
  if (!_allowed(req)) return _send(res, 429, { ok: false, error: 'rate_limited' });
  let body = null;
  try {
    body = await _readJson(req);
  } catch {
    return _send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const source = body && typeof body === 'object' ? body : {};
  const grantToken = String(source.grantToken == null ? '' : source.grantToken);
  const grantorInstanceId = String(source.grantorInstanceId == null ? '' : source.grantorInstanceId).trim();
  const grantorName = String(source.grantorName == null ? '' : source.grantorName).trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
  const code = String(source.code == null ? '' : source.code).trim();
  if (!grantToken.startsWith(GRANT_PREFIX) || grantToken.length > MAX_GRANT_TOKEN_LENGTH) return _badRequest(res, 'grant_token');
  if (!grantorInstanceId || grantorInstanceId.length > MAX_INSTANCE_ID_LENGTH) return _badRequest(res, 'grantor_instance_id');
  if (!code || code.length > MAX_CODE_LENGTH) return _badRequest(res, 'code');
  await ready();
  const links = _links();
  // The code is spent HERE — the moment, and the only moment, the relationship is established.
  if (!_offers().redeem(code)) return _send(res, 403, { ok: false, error: 'pairing_code_invalid' });
  const created = links.create({ grantorInstanceId, grantorName, grantToken });
  await links.flush();
  // The attach token leaves this process exactly once; the identity is B's own, so H learns who
  // it just linked to from the machine itself rather than from anything the operator typed.
  const self = _selfIdentity();
  return _send(res, 200, {
    ok: true,
    linkId: created.linkId,
    attachToken: created.attachToken,
    peerInstanceId: self.instanceId,
    peerName: self.displayName,
  });
}

/**
 * The one read-only probe a reaching machine may run over a link (lib/machine-registry.js's
 * reach probe). It answers H's identity and the CALLER's own reach capability — never
 * anything about H's sessions, grants or config.
 */
async function handleHello(req, res) {
  const auth = (req && (req.ctmAuth || req.auth)) || null;
  const identity = _selfIdentity();
  const grantId = String((auth && auth.reachGrantId) || '');
  const record = grantId ? _store().get(grantId) : null;
  return _send(res, 200, {
    ok: true,
    instanceId: identity.instanceId,
    displayName: identity.displayName,
    scopes: Array.from((auth && auth.scopes) || []).sort(),
    expiresAt: record ? record.expiresAt : null,
  });
}

/** The one consumer of the raw token — the path-M handover. Read-once. */
function _takeMintedToken(grantId) {
  const key = String(grantId || '');
  if (!_minted.has(key)) return null;
  const token = _minted.get(key);
  _minted.delete(key);
  return token;
}

/** Test/DI seam: the audit store, built once from the same data dir the grant store uses. */
let _audit = null;
function _auditStore() {
  if (_audit) return _audit;
  const dataDir = () => (_deps && _deps.dataDir) || require('../data-dir').getDataDir();
  const path = require('node:path');
  _audit = createAuditStore({
    filePath: () => path.join(dataDir(), 'reach', 'audit.jsonl'),
    now: _now,
  });
  return _audit;
}

/**
 * Rows for requests that arrived on a reach link. Registered with prependListener so the mark is
 * read before any other 'request' listener (nothing on the path mutates it, but the reach mark is
 * the one field that decides whether a row is written at all).
 */
function _auditListener(req, res) {
  const ingress = reachIngressOf(req);
  if (!ingress) return;
  // puts the refusal CODE on the row, and counts by code — but the code only exists in the
  // body the auth wall writes (`{error: <code>, auth_error: <source>}`, server.js `_sendAuthFailure`)
  // and `res.on('finish')` cannot read a response body. Capture the body chunk here instead; this
  // wrapper exists on reach ingress only, so no other response in the process pays for it.
  const chunks = [];
  const end = res.end;
  res.end = function endWithCapture(chunk, ...rest) {
    try {
      if (typeof chunk === 'string') chunks.push(Buffer.from(chunk, 'utf8'));
      else if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    } catch { /* expected: an unreadable body simply names no refusal code */ }
    return end.call(this, chunk, ...rest);
  };
  res.on('finish', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const auth = (req && (req.ctmAuth || req.auth)) || null;
    const status = Number(res.statusCode) || 0;
    // Every refused reach request (an untagged route, a wrong ingress, a scope miss) is counted
    // by its CODE, so a B-side worker that dialled the wrong route shows up as `reach_not_allowed`
    // even though nothing on B ever saw H's decision.
    const code = status >= 400 ? _refusalCodeOf(body) : '';
    if (status >= 400) {
      const key = code || `http_${status}`;
      _refusals.set(key, (_refusals.get(key) || 0) + 1);
    }
    const row = {
      at: _now(),
      grantId: String((auth && auth.reachGrantId) || ingress.grantId || ''),
      peerInstanceId: String((auth && auth.reachPeerInstanceId) || ''),
      actor: String((auth && auth.actor) || ''),
      kind: 'http',
      method: String(req.method || ''),
      // The query string is dropped: `?token=` is a credential on this machine (server.js's
      // getAuthToken), and an audit row is the wrong place to persist one.
      path: String(req.url || '').split('?')[0],
      status,
      code,
    };
    _auditStore().append(row);
  });
}

/**
 * The refusal code a JSON failure body names — `auth_error` first (server.js sets it only when the
 * caller was not authenticated at all, so it carries the more specific ingress reason, e.g.
 * `reach_no_forward` where `error` says only `unauthorized`), then `error`, then `code`. '' for a
 * body that names none. Bounded, because the body is remote input.
 */
function _refusalCodeOf(body) {
  const text = String(body || '');
  if (!text.trim()) return '';
  try {
    const parsed = JSON.parse(text);
    return String((parsed && (parsed.auth_error || parsed.error || parsed.code)) || '').slice(0, 80);
  } catch {
    return ''; // expected: a non-JSON refusal body names no code
  }
}

// ---------------------------------------------------------------------------------------------
// The WS half of the reach audit, plus the refusal counters the owner
// reads through GET /api/reach/grants. WS messages arrive far too often to log one by one (an input
// frame per keystroke), so ONE row per (grantId, wsType, ok) per minute is written — the shape
// names — and `no timers` is honoured by comparing against the injected clock on write.
// ---------------------------------------------------------------------------------------------
const WS_AUDIT_MIN_INTERVAL_MS = 60_000;
const _wsAuditAt = new Map(); // `${grantId}\0${wsType}\0${ok}` -> last written ms
const _refusals = new Map(); // code -> count (WS decisions here; HTTP refusals by status below)

/**
 * One reach audit row for a WS auth decision on a reach principal. Never throws (an audit
 * fault must never change an authorization outcome), and returns whether a row was written.
 *
 * @param {object} auth       the resolved principal (`ws.auth`)
 * @param {string} wsType     the message type the decision was taken for
 * @param {object} decision   `{ ok, code }` from the WS authorize path
 */
function noteWsDecision(auth, wsType, decision) {
  try {
    if (!auth || auth.source !== 'reach-grant') return false;
    const ok = !!(decision && decision.ok);
    const code = String((decision && decision.code) || '');
    if (!ok && code) _refusals.set(code, (_refusals.get(code) || 0) + 1);
    const grantId = String(auth.reachGrantId || '');
    const type = String(wsType || '');
    const key = `${grantId}\u0000${type}\u0000${ok ? '1' : '0'}`;
    const now = _now();
    if (now - (_wsAuditAt.get(key) || 0) < WS_AUDIT_MIN_INTERVAL_MS) return false;
    _wsAuditAt.set(key, now);
    _auditStore().append({
      at: now,
      grantId,
      peerInstanceId: String(auth.reachPeerInstanceId || ''),
      actor: String(auth.actor || ''),
      kind: 'ws',
      wsType: type,
      status: ok ? 200 : 403,
      code,
    });
    return true;
  } catch {
    return false; // expected: an audit fault is never an authorization outcome
  }
}

/** the in-memory refusal counters (`code -> count`), as GET /api/reach/grants serves them. */
function refusalCounts() {
  const out = {};
  for (const [code, count] of _refusals) out[code] = count;
  return out;
}

/** Prepend the reach audit listener on one http server. Idempotent per server instance. */
function wireAudit(httpServer) {
  if (!httpServer || typeof httpServer.prependListener !== 'function') return false;
  if (httpServer.__ctmReachAuditWired) return false;
  httpServer.__ctmReachAuditWired = true;
  httpServer.prependListener('request', _auditListener);
  return true;
}

/**
 * Boot: configure (no-ops when already configured), register the routes ONCE, load BOTH stores
 * (H's grants and B's links — one of them is always empty), start the dialer, and prepend the audit
 * listener on every listener server. One call from server.js.
 *
 * The dialer emits its reach connections into the app server `getAppServer()` names — the process-wide
 * UNBOUND server (server/init/06.js `S._reachAppServer`) that carries BOTH the 'request' and the
 * 'upgrade' handlers (a reach WebSocket upgrade is answered by the same server via
 * lib/reach-links.js). It must never be a TCP LISTENER: a reach CONNECT stream carries plain HTTP
 * (the coordinator's egress is `http://127.0.0.1:<port>`, lib/reach-links.js), so emitting it into a
 * TLS listener made every tunnelled request die as an empty reply
 *
 * `getHttpServer()[0]` is the FALLBACK, for a caller that wires no app server — its 'upgrade' handler
 * is what makes a reach attach answerable there.
 *
 * @param {{getHttpServer?: () => (import('node:http').Server|import('node:http').Server[]|null),
 *          getAppServer?: () => (import('node:http').Server|null),
 *          deps?: object}} [options]
 */
function boot(options = {}) {
  if (options.deps) configure(options.deps);
  if (!_registered) {
    register();
    _registered = true;
  }
  const servers = typeof options.getHttpServer === 'function' ? options.getHttpServer() : null;
  const list = Array.isArray(servers) ? servers : [servers];
  // Prefer the unbound app server; a caller that has none keeps the old listener target.
  const appServer = typeof options.getAppServer === 'function' ? options.getAppServer() : null;
  _dialerHttpServer = appServer || list[0] || null;
  for (const server of list) wireAudit(server);
  _ready = Promise.resolve()
    .then(() => Promise.all([_store().load(), _links().load()]))
    .then(() => {
      // The BOOT SWEEP.
      // Links (and the grants beside them) filed under an env-derived placeholder id predate
      // refusal at create time; the registry read skips them (`lib/machine-registry-reach.js`) and this
      // deletes them once, at boot, so the stale "Placeholder Hub" row is gone rather than merely hidden. The
      // predicate and the granted store are this module's (FALLBACK_INSTANCE_ID_RE is defined here);
      // a store fault is REPORTED and never fails the boot (verify() already fails closed to 401).
      try {
        _links().forgetPlaceholderLinks({
          isPlaceholder: (id) => require('../reach-links').FALLBACK_INSTANCE_ID_RE.test(String(id)),
          grants: _store(),
        });
      } catch (error) {
        if (_deps && _deps.warn) _deps.warn(`[reach] placeholder boot sweep failed: ${(error && error.message) || String(error)}`);
      }
      // H's side: re-dial every grant that already carries an attach token (a restart must not need
      // the owner to re-mint). On B this is a no-op — B has no grants.
      _dialer().start();
    })
    .catch((error) => {
      // A machine with no grants/links file, or an unreadable one, is a machine with no reach
      // credential — verify() fails closed to 401. Never a failed boot.
      if (_deps && _deps.warn) _deps.warn(`[reach] boot load failed: ${error?.message || error}`);
    });
  return _ready;
}

function register() {
  registerApiRoutes('reach', [
    { method: 'GET', path: '/api/reach/grants', handler: (req, res) => handleGrantsList(req, res) },
    { method: 'POST', path: '/api/reach/grants', handler: (req, res) => handleGrantsMint(req, res) },
    { method: 'DELETE', regex: /^\/api\/reach\/grants\/([^/]+)$/, handler: (req, res, url, params) => handleGrantsRevoke(req, res, url, params) },
    { method: 'GET', path: '/api/reach/hello', handler: (req, res) => handleHello(req, res) },
    // B side. `POST` is the peer-control write H dials; the two admin rows are B's own UI.
    { method: 'POST', path: '/api/reach/links', handler: (req, res) => handleLinksCreate(req, res) },
    { method: 'GET', path: '/api/reach/links', handler: (req, res) => handleLinksList(req, res) },
    { method: 'DELETE', regex: /^\/api\/reach\/links\/([^/]+)$/, handler: (req, res, url, params) => handleLinksForget(req, res, url, params) },
    // path C. The offer mint is an ordinary admin mutation (lib/auth-rules.js's reach
    // block carries its row); the join is PRE-AUTH and dispatched before the auth wall, exactly like
    // POST /api/machine-pairing/join — so it deliberately has NO auth-rules row.
    { method: 'POST', path: '/api/reach/offers', handler: (req, res) => handleOffers(req, res) },
    { phase: 'api-cloudflare', method: 'POST', path: '/api/reach/join', handler: (req, res) => handleJoin(req, res) },
  ]);
}

module.exports = {
  configure,
  register,
  boot,
  // the ONE placeholder-id literal, exported so the registry read
  // (lib/machine-registry-reach.js) and the boot sweep (lib/reach-links.js) reuse it instead of
  // copying `^ctm-unknown-host-\d+$` a second and third time.
  // A getter: the literal's home (lib/reach-links.js) loads `ws`; see the lazy use above.
  get FALLBACK_INSTANCE_ID_RE() { return require('../reach-links').FALLBACK_INSTANCE_ID_RE; },
  ready,
  wireAudit,
  handleGrantsList,
  handleGrantsMint,
  handleGrantsRevoke,
  handleHello,
  noteWsDecision,
  refusalCounts,
  handleLinksCreate,
  // The receiver half's seam, exported so the route test drives it and pins the authenticated-id
  // contract (a body-named id is never filed).
  recordPeerBoxDeclaration,
  handleLinksList,
  handleLinksForget,
  handleOffers,
  handleJoin,
  _takeMintedToken,
  _auditStore,
  _resetReachApiForTests,
  _defaultSelfIdentity,
};
