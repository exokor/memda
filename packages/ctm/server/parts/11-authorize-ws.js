const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const getMemda = require('./02-get-memda');
const runCtm = require('./06-run-ctm');
const { withTimeout } = require('../../lib/concurrency-pool');
const runtimeDev = require('./15-runtime-dev');
const scheduleRecent = require('./17-schedule-recent');
const stateSync = require('./27-state-sync');
const sessionPayload = require('./44-session-payload');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WS_AUTH_TICKET_MAX = 256;

// The lossy-telemetry rate kind. A
// refusal whose kind is `receipt` (`frame-receipt`) is dropped WITHOUT an `auth-error` reply. Required
// straight from the limiter (the file already reaches lib/ for `reach`/`owner-auth-audit`) so the drop
// branch and the bucket selector key on ONE spelling of the constant. Declared here, below the
// generated require header, because the splitter rebuilds that header from its plan.
const { RATE_KIND_RECEIPT, RATE_KIND_TERMINAL_INPUT, RATE_EXEMPT_OWNER_PRINCIPAL, isOwnerPrincipal, rateKeyFor } = require('../../lib/auth-rate-limit');
// The two token shapes that can
// never name a device row — a machine-pool/env peer credential and a `ctmreach1_` reach grant — are
// tested with lib/auth-context.js's OWN spellings (never a second copy) so the request path can skip
// the doomed device lookup. Declared here, beside the rate-limit require, because the splitter
// rebuilds the generated header above from its plan.
const { isPeerCredentialToken, REACH_GRANT_PREFIX } = require('../../lib/auth-context');


// Single-flight: overlapping checkpoints would just queue on the serial worker and re-do work.
function _runWalCheckpointOnce(wrapped) {
  if (S._walCheckpointInFlight) return S._walCheckpointInFlight;
  const p = Promise.resolve()
    .then(() => wrapped())
    .catch(() => {})
    .finally(() => { if (S._walCheckpointInFlight === p) S._walCheckpointInFlight = null; });
  S._walCheckpointInFlight = p;
  return p;
}

function _createBoundedPruneRunner({ op, label, timeoutMs }) {
  let inFlight = false;
  let continuationTimer = null;
  const scheduleContinuation = (delayMs) => {
    if (continuationTimer) return;
    continuationTimer = setTimeout(() => {
      continuationTimer = null;
      run();
    }, delayMs);
    continuationTimer.unref?.();
  };
  const run = () => {
    if (inFlight) return Promise.resolve({ skipped: 'already_running' });
    if (scheduleRecent._underTransientLoadSurge()) {
      scheduleContinuation(30 * 1000);
      return Promise.resolve({ skipped: 'load_pressure' });
    }
    inFlight = true;
    return runCtm._runCtmDbWorkerOp(op, {}, {
      timeoutMs,
      bestEffort: true,
      priority: 'low',
      requestClass: 'background',
      coalesceKey: `bounded-prune:${op}`,
    }).then((result) => {
      if (result?.deleted) console.warn(`[${label}] pruned ${result.deleted} row(s)`);
      if (result?.hasMore) scheduleContinuation(1000);
      return result;
    }).catch((err) => {
      if (err && err.code !== 'CTM_DB_OWNER_WORKER_DISABLED') {
        console.warn(`[${label}] prune failed: ${err.message}`);
      }
      return { skipped: 'worker_unavailable', error: err?.message || String(err) };
    }).finally(() => {
      inFlight = false;
    });
  };
  return run;
}

function getTokenFromCookie(req) {
  return getCookie(req, 'ctm_token');
}

function getCookie(req, name) {
  const cookie = req.headers.cookie || '';
  const escaped = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = cookie.match(new RegExp('(?:^|;\\s*)' + escaped + '=([^;]+)'));
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

function getAuthToken(req, url) {
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, '') || '';
  if (String(url?.pathname || '').startsWith('/api/sync/')) {
    return bearer || getTokenFromCookie(req);
  }
  return url.searchParams.get('token')
    || bearer
    || getTokenFromCookie(req);
}

function isLocalhost(req) {
  return S.isLoopbackRequest(req);
}
function _warnDeviceTokenLookupFailure(err, req, url) {
  const now = Date.now();
  if (now - S._lastDeviceTokenLookupWarnAt < 30_000) return;
  S._lastDeviceTokenLookupWarnAt = now;
  const route = `${req?.method || 'REQUEST'} ${url?.pathname || ''}`.trim();
  const remoteIp = req ? _remoteIpFromReq(req) : '';
  const message = String(err?.message || err || 'unknown error').slice(0, 300);
  console.warn(`[mobile-auth] device token lookup failed (${route || 'unknown route'} from ${remoteIp || 'unknown ip'}): ${message}`);
}

// The request-path device-token
// lookup must never queue on the base WRITER. `S.mobileAuthStore.resolveDeviceToken` is bridged to
// the db-owner worker (_installStoreMutationBridges), so awaiting it here lined every remote HTTP
// request up behind whatever owner write held the writer (live: a long stall with no response headers).
// The lookup is pure reads, so it now runs on the read pool (runCtm._lookupDeviceTokenOffWriter),
// bounded by this hard deadline; a lookup that cannot answer in time is a RETRYABLE store-busy 503,
// never a silent hang. The one write it can produce (the 60 s sliding renewal) is dispatched after
// the fact and never awaited.
const AUTH_LOOKUP_DEADLINE_MS = 2000;
const AUTH_LOOKUP_TIMED_OUT = Object.freeze({ __authLookupTimedOut: true });

function _withAuthLookupDeadline(promise, ms) {
  // The shared race-against-a-timer helper (lib/concurrency-pool.js): resolves the sentinel on timeout.
  return withTimeout(promise, ms, AUTH_LOOKUP_TIMED_OUT);
}

async function _legacyAuthContextForRequest(req, url) {
  let resolvedDeviceToken = null;
  const token = getAuthToken(req, url);
  const effectiveRemote = S.shouldForceRemoteForTest(req) || !isLocalhost(req);
  // A peer credential (`ctmpool1_…` or an env peer token) is resolved synchronously by
  // lib/auth-context.js `resolveSyncPeerToken` with no I/O; a reach grant is refused by ingress there.
  // Neither can ever match a device row, so the device lookup is pure waste — and, before this,
  // a doomed writer round trip on the hot path. Skip it.
  const skipsDeviceLookup = !!token
    && (isPeerCredentialToken(token) || String(token).startsWith(REACH_GRANT_PREFIX));
  if (token && effectiveRemote && !skipsDeviceLookup) {
    const context = {
      remoteIp: _remoteIpFromReq(req),
      userAgent: req.headers?.['user-agent'] || '',
      transport: 'remote',
      stepUpToken: getCookie(req, 'ctm_step_up'),
    };
    try {
      const outcome = await _withAuthLookupDeadline(
        runCtm._lookupDeviceTokenOffWriter(token, context),
        AUTH_LOOKUP_DEADLINE_MS,
      );
      if (outcome === AUTH_LOOKUP_TIMED_OUT) {
        // The store is SLOW, not the credential bad: refuse as a retryable store-busy 503 so a phone
        // backs off instead of being signed out. The abandoned read still settles on its own; its
        // rejection (if any) is handled inside _withAuthLookupDeadline, and a late successful read is
        // simply dropped — the next authenticated request re-derives the same renewal.
        resolvedDeviceToken = { authenticated: false, code: 'auth_store_busy', retryable: true };
      } else {
        resolvedDeviceToken = outcome;
        if (outcome && outcome.renewal) runCtm._dispatchDeviceTokenRenewal(token, context, outcome.renewal);
      }
    } catch (err) {
      _warnDeviceTokenLookupFailure(err, req, url);
      resolvedDeviceToken = { authenticated: false, code: 'device_token_lookup_failed', retryable: true };
    }
  }
  return S.resolveAuthContext(req, url, {
    config: S.config,
    getAuthToken,
    isLocalhost,
    resolveDeviceToken: () => resolvedDeviceToken,
  });
}

async function _authContextForRequest(req, url) {
  return require('../../lib/microsoft-owner-server').resolveOwnerRequestContext(S._microsoftOwnerRuntime, req, url, _legacyAuthContextForRequest);
}

// The LAN ingress
// mark and the machines-only rule are owned by lib/lan-listener.js (beside the listener that writes
// the mark). These two thin readers are this module's only surface for them, loaded lazily so this
// file's generated require header — which the splitter rebuilds from its plan — stays untouched.
function _lanIngressModule() {
  return require('../../lib/lan-listener');
}

/** True when this request arrived on a LAN listener (the socket carries the global mark). */
function _isLanIngressRequest(req) {
  return _lanIngressModule().isLanIngressSocket(req && req.socket);
}

// The proxy-refusal hint for a local 401/403. Loaded lazily, exactly like the
// LAN readers above, so this file's generated require header — rebuilt by the splitter from its
// plan — stays untouched.
function _proxyRefusalNotice(req) {
  return require('@memda/shared/request-provenance').proxyRefusalNotice(req);
}

/** The machines-only refusal for this request, or null. Pure — see lib/lan-listener.js. */
function _lanMachinesOnlyRefusal(req, auth) {
  return _lanIngressModule().lanMachinesOnlyRefusal(req, auth);
}

/**
 * The ONE
 * deny-by-default gate for a LAN-marked socket, run BEFORE every dispatch phase in `_handleHttpRequest`.
 *
 * A request whose socket carries no LAN mark is none of this gate's business: it returns `true`
 * immediately and resolves no credential. On a LAN socket, only the three `LAN_FIRST_CONTACT_ROUTES`
 * are admitted WITH NO CREDENTIAL; anything else resolves its principal through the legacy
 * resolver (never the owner runtime — a LAN request is never the owner) and passes the same
 * machines-only rule `_authorizeHttpRequest` applies at :455-460 (kept there as defence in depth).
 *
 * @returns {Promise<boolean>} true = keep dispatching; false = a response was already written
 */
async function _lanIngressGate(req, res, url) {
  const lan = _lanIngressModule();
  if (!lan.isLanIngressSocket(req && req.socket)) return true;
  if (lan.isLanFirstContactRoute(req.method, url.pathname)) return true;
  const auth = await _legacyAuthContextForRequest(req, url);
  const refusal = lan.lanMachinesOnlyRefusal(req, auth);
  if (refusal) {
    _sendAuthFailure(res, refusal, req);
    return false;
  }
  req.ctmAuth = auth;
  return true;
}

async function _allowedOriginsForAuth(auth) {
  const origins = new Set(S.parseAllowedOrigins(S.serverConfig.CTM_ALLOWED_ORIGINS || ''));
  if (auth?.authenticated && !auth.isLoopback && auth.deviceId) {
    try {
      const credentials = await runCtm._readMobileAuthStore('listCredentialsForDevice', auth.deviceId);
      for (const credential of credentials) {
        for (const origin of S.parseAllowedOrigins(credential.origin || '')) origins.add(origin);
      }
    } catch {}
  }
  return Array.from(origins).join(',');
}

function _normalizeAuthFailureSource(source) {
  const value = String(source || '').trim().replace(/-/g, '_');
  return value || '';
}

function _isTransientAuthFailureSource(source) {
  const value = _normalizeAuthFailureSource(source);
  // The bounded request-path device lookup is
  // transient in exactly the device_token_lookup_failed sense — a 503 + Retry-After, never a 401 that
  // makes a phone re-pair. Kept beside that member rather than in the (unowned) S.TRANSIENT_AUTH_FAILURE_SOURCES.
  if (value === 'auth_store_busy') return true;
  return !!value && S.TRANSIENT_AUTH_FAILURE_SOURCES.has(value);
}

function _cleanupWsAuthTickets(now = Date.now()) {
  for (const [ticket, record] of S._wsAuthTickets) {
    if (!record || record.expiresAt <= now || S._wsAuthTickets.size > WS_AUTH_TICKET_MAX) {
      S._wsAuthTickets.delete(ticket);
    }
  }
}

function _cloneAuthForWsTicket(auth) {
  const clone = S.cloneAuthContextForWsTicket(auth);
  S.wsDeviceCredentialProof.transferDeviceCredentialProof(auth, clone);
  return clone;
}

function _createWsAuthTicket(req, auth) {
  const now = Date.now();
  _cleanupWsAuthTickets(now);
  const ticket = crypto.randomBytes(24).toString('base64url');
  const owner = auth?.principal?.kind === 'owner' ? {
    sessionId: String(auth.ownerSessionId || ''),
    generation: Number(auth.ownerGeneration),
    absoluteExpiresAt: Number(auth.expiresAt || 0),
    idleExpiresAt: Number(auth.idleExpiresAt || 0),
  } : null;
  const expiresAt = Math.min(
    now + S.WS_AUTH_TICKET_TTL_MS,
    ...(owner ? [owner.absoluteExpiresAt, owner.idleExpiresAt] : []),
  );
  if (owner) owner.ticketExpiresAt = expiresAt;
  if (!owner && auth?.source === 'device-token' && auth.authenticated === true && auth.isLoopback === false) {
    const url = new URL(req.url, 'http://localhost');
    S.wsDeviceCredentialProof.captureDeviceCredentialProofFromRequest(auth, req, url, { getAuthToken, getCookie });
  }
  S._wsAuthTickets.set(ticket, {
    auth: owner ? null : _cloneAuthForWsTicket(auth),
    origin: S.requestOrigin(req),
    deviceId: String(auth?.deviceId || ''),
    owner,
    expiresAt,
  });
  return { ticket, expiresAt };
}

function _wsTicketFromRequest(req, url) {
  const protocols = String(req.headers?.['sec-websocket-protocol'] || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  for (const protocol of protocols) {
    if (protocol.startsWith('ctm-ticket.')) return protocol.slice('ctm-ticket.'.length);
    if (protocol.startsWith('ctm.ws-ticket.')) return protocol.slice('ctm.ws-ticket.'.length);
  }
  if (process.env.CTM_WS_AUTH_QUERY_TICKET === '0') return '';
  return String(url.searchParams.get('ws_ticket') || '').trim();
}

function _consumeWsAuthTicket(req, url) {
  const ticket = _wsTicketFromRequest(req, url);
  if (!ticket) return null;
  const record = S._wsAuthTickets.get(ticket);
  S._wsAuthTickets.delete(ticket);
  if (!record) {
    return { authenticated: false, isLoopback: false, scopes: new Set(), source: 'ws_ticket_invalid' };
  }
  if (record.expiresAt <= Date.now()) {
    return { authenticated: false, isLoopback: false, scopes: new Set(), source: 'ws_ticket_expired' };
  }
  const origin = S.requestOrigin(req);
  if (record.origin && origin && record.origin !== origin) {
    return { authenticated: false, isLoopback: false, scopes: new Set(), source: 'ws_ticket_origin_mismatch' };
  }
  if (record.owner) {
    const marker = { authenticated: false, isLoopback: false, scopes: new Set(), source: 'owner_ws_ticket' };
    Object.defineProperty(marker, '_ownerTicket', {
      value: { ...record.owner, origin: record.origin },
      enumerable: false,
    });
    return marker;
  }
  return _cloneAuthForWsTicket(record.auth);
}

function _purgeWsAuthTicketsForDeviceIds(deviceIds) {
  const ids = new Set((Array.isArray(deviceIds) ? deviceIds : [deviceIds]).map(String).filter(Boolean));
  if (!ids.size) return 0;
  let purged = 0;
  for (const [ticket, record] of S._wsAuthTickets) {
    if (ids.has(String(record?.deviceId || record?.auth?.deviceId || ''))) {
      S._wsAuthTickets.delete(ticket);
      purged += 1;
    }
  }
  return purged;
}

function _sendAuthFailure(res, decision, req) {
  const authError = _normalizeAuthFailureSource(decision?.authError || decision?.authSource);
  // "the store could not be read in time" is a
  // distinct, retryable outcome — 503 + Retry-After: 2 and its own JSON body — not the generic
  // auth-failure shape, so a phone (or the pool peer) retries the same request instead of treating a
  // busy store as a revoked credential.
  if (authError === 'auth_store_busy') {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
    res.end(JSON.stringify({ ok: false, code: 'auth_store_busy', retryable: true }));
    return;
  }
  const transientAuth = _isTransientAuthFailureSource(authError);
  const status = transientAuth ? 503 : (decision?.status || 403);
  const headers = { 'Content-Type': 'application/json' };
  // A rate-limit refusal (`rate_limited`, status 429) carries the wait in BOTH places so a client that
  // reads the body (the grant card's `grantFailureText`) and one that reads the header (net-scheduler,
  // private-state-scope) can both act on it: `Retry-After` in delay-seconds (RFC 9110 section 10.2.3) and the
  // same value in the JSON body as `retryAfterMs`. A decision with no retry hint emits neither, so
  // every other refusal body is byte-identical to before.
  const retryAfterMs = transientAuth ? (decision?.retryAfterMs || 2000) : decision?.retryAfterMs;
  if (retryAfterMs) headers['Retry-After'] = String(Math.ceil(retryAfterMs / 1000));
  const payload = { error: decision?.code || 'forbidden' };
  if (retryAfterMs) payload.retryAfterMs = retryAfterMs;
  if (authError) payload.auth_error = authError;
  // A 401/403 whose cause this machine can name (a local proxy, an invalid
  // browser Origin) gains `hint` + a one-line `message`, and for origin_invalid the value class.
  // A 429/503 keeps its own shape, and every request with no proxy/Origin signal emits exactly its
  // pre-change body — no check is loosened and the status above is never touched.
  if (status === 401 || status === 403) {
    const notice = _proxyRefusalNotice(req);
    if (notice) {
      payload.hint = notice.hint;
      payload.message = notice.message;
      if (notice.origin) payload.origin = notice.origin;
    }
  }
  if (transientAuth) {
    payload.retryable = true;
    payload.message = 'CTM could not verify this phone token yet. Retrying without signing out.';
  }
  if (decision?.code === 'bootstrap_local_required') {
    payload.message = 'No passkey exists yet, so setup can only be finished from this machine or its Tailscale address. Open CTM from localhost or the tailnet URL to continue.';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

function _remoteIpFromReq(req) {
  return S.requestClientIp(req);
}

function _auditAuthDecision({ req, auth, rule, decision, route, wsType, action, ownerLifecycle }) {
  try {
    if (auth?.isLoopback && decision?.ok) return;
    const details = {};
    if (!decision?.ok && auth?.source) details.authSource = auth.source;
    if (auth?.retryable) details.retryable = true;
    if (auth?.stepUpSessionHashPrefix) details.stepUpHashPrefix = auth.stepUpSessionHashPrefix;
    const lifecycle = require('../../lib/owner-auth-audit').ownerLifecycleDetails(ownerLifecycle);
    if (lifecycle) details.ownerLifecycle = lifecycle;
    S.mobileAuthStore.insertAudit(S.dbModule.getDb(), {
      deviceTokenId: auth?.deviceId || null,
      action: action || (wsType ? 'ws' : 'http'),
      route: route || '',
      wsType: wsType || '',
      scope: rule?.scope || '',
      decision: decision?.ok ? 'allow' : (decision?.code === 'rate_limited' ? 'rate_limited' : 'deny'),
      code: decision?.code || '',
      remoteIp: req ? _remoteIpFromReq(req) : '',
      userAgent: req?.headers?.['user-agent'] || '',
      details: Object.keys(details).length ? details : null,
    });
  } catch {}
}

function _rateLimitDecision(auth, rule, keyPath, sessionId) {
  if (auth?.isLoopback) return { ok: true };
  // Owner-principal exemption: the owner and
  // the owner's own enrolled devices/machines (paired phone `device-token`, `machine-pool`/`pool-uplink`
  // boxes, `microsoft-owner-session`, the configured env/admin bearer) are NEVER charged to a token
  // bucket. Short-circuited BEFORE any bucket lookup — and before `rateKindForRule`/`rateKeyFor` — so no
  // bucket is ever created or drawn for them. Third-party (`reach-grant`), unauthenticated and
  // pre-auth callers keep every bucket; see `isOwnerPrincipal` in lib/auth-rate-limit.js for the
  // explicit source allowlist. The refusal/diagnostic paths are untouched: an owner caller simply never
  // reaches them.
  if (isOwnerPrincipal(auth)) return { ok: true, kind: RATE_EXEMPT_OWNER_PRINCIPAL };
  const principal = auth?.deviceId || auth?.tokenHashPrefix || 'anonymous';
  // The authenticated principal is
  // handed to the bucket selector so a `peer-control` hub relay is charged to the wide `peer`
  // bucket instead of `admin`/`mutation`. Every other caller's bucket is unchanged (rateKindForRule
  // ignores the argument without that scope).
  const kind = S.rateKindForRule(rule, keyPath, auth);
  // The four relayed
  // session-sync rows are charged per SESSION (`rateKeyFor`: `<principal>\0<sessionId>`), so one
  // hub's reconnect burst across many sessions no longer shares the hub-wide bucket (the
  // `ws-message-rate-limited` rows); no session named => `default`, never unbounded.
  // `terminal-input` (relayed keystrokes) is keyed per session the same way, so one
  // session's typing can never exhaust another session's bucket.
  const perSessionKind = kind === 'session-sync' || kind === RATE_KIND_TERMINAL_INPUT;
  const charged = perSessionKind && !sessionId ? 'default' : kind;
  const key = perSessionKind ? rateKeyFor(kind, principal, sessionId) : principal;
  // A `credit`
  // message (a flow-control `ack`) is NEVER charged to a bucket — refusing it stalls the box's own
  // frame pipeline. Short-circuited AFTER authorization and BEFORE any bucket lookup.
  if (charged === S.RATE_KIND_CREDIT) return { ok: true, kind: charged };
  const decision = S.authRateLimiter.check(charged, key);
  // The bucket the decision was charged to rides on the decision itself, so the refusal path names it.
  return decision.ok ? { ...decision, kind: charged } : { status: 429, ...decision, kind: charged };
}
// The process-lifetime count of refusals dropped WITHOUT an `auth-error` reply, keyed by
// rate kind. The audit row (`ws_rate_limit`) and `_noteWsMessageRateLimited` still record every one of
// them; this Map is the cheap, restart-scoped diagnostic the live bench reads (many silent `receipt`
// refusals produced a flood of reply frames before this — pure tunnel cost).
const _wsSilentRateLimitDrops = new Map();
function _noteWsSilentRateLimitDrop(rateKind) {
  const kind = String(rateKind || '');
  const next = (_wsSilentRateLimitDrops.get(kind) || 0) + 1;
  _wsSilentRateLimitDrops.set(kind, next);
  return next;
}
function getWsSilentRateLimitDrops() {
  return Object.fromEntries(_wsSilentRateLimitDrops);
}

function _noteWsMessageRateLimited(sessionId, wsType, rateKind, principalKind) {
  if (!sessionId) return;
  const type = String(wsType || '');
  const kind = String(rateKind || '');
  const principal = String(principalKind || '');
  if (S._wsMessageRateLimitFirstSeen.noteFirst(`${sessionId} ${type}`)) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'ws-message-rate-limited-first', { wsType: type, rateKind: kind, principalKind: principal });
  }
  const reported = S._wsMessageRateLimitThrottle.note(sessionId, type);
  if (reported == null) return;
  console.warn(`[ws-rate-limit] session=${String(sessionId).slice(0, 8)} type=${type} kind=${kind} principal=${principal} count=${reported}`);
  wsOutbound.recordSessionDiagnostic(sessionId, 'ws-message-rate-limited', { wsType: type, rateKind: kind, principalKind: principal, count: reported });
}

// Go-Live wizard bootstrap gate:
// fails CLOSED (treats a lookup error as "zero credentials", i.e. requires
// local/tailnet) rather than open, since this only ever narrows an admin
// token's remote reach — never an availability-critical path.
async function _goliveBootstrapZeroWebauthnCredentials() {
  try {
    return await runCtm._readMobileAuthStore('countWebAuthnCredentials') === 0;
  } catch {
    return true;
  }
}

// The headers
// a real browser sends on every fetch and navigation, and that no CLI, hook, curl or Node/agent
// client ever sends. PRESENCE is the whole signal here — the VALUES are parsed by the ONE canonical
// grammar in packages/shared/request-provenance.js, through S.authorizeRequestOrigin at the call site below,
// never re-parsed in this file.
const BROWSER_EVIDENCE_HEADERS = Object.freeze([
  'origin', 'referer', 'referrer',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user',
]);
// The methods the unruled-route origin gate does NOT cover: this gate closes the state-changing half
// only, and the handlers that write on GET are moved off GET separately.
const UNRULED_ORIGIN_GATE_EXEMPT_METHODS = Object.freeze(['GET', 'HEAD', 'OPTIONS']);

// True when this request carries browser provenance. An own-present blank/null/undefined header is
// NOT evidence (a client that sets an empty header is not a browser), and neither is a header this
// request never carried at all.
function _hasBrowserEvidence(req) {
  const headers = (req && req.headers) || {};
  for (const name of BROWSER_EVIDENCE_HEADERS) {
    if (!Object.prototype.hasOwnProperty.call(headers, name)) continue;
    const value = headers[name];
    if (Array.isArray(value)) {
      if (value.some((entry) => String(entry === undefined || entry === null ? '' : entry).trim() !== '')) return true;
      continue;
    }
    if (value === undefined || value === null) continue;
    if (String(value).trim() !== '') return true;
  }
  return false;
}

// An UNRULED route keeps today's loopback trust ONLY for a request with no
// browser evidence. A browser-originated state-changing request on an unruled route runs the SAME
// gate the ruled path runs (the `authorizeRequestOrigin` call below): same function, same allowlist,
// same 403 codes (`origin_not_allowed`, `fetch_site_not_allowed`). CLI, hooks, curl, Node fetch
// clients and agent tools send none of the evidence headers and keep today's behaviour exactly; a
// browser GET to an unruled route is unchanged here (the GET writers are handled separately), and a
// cross-site GET is already stopped earlier, by isLoopbackRequest.
function _unruledLoopbackNeedsOriginGate(req) {
  const method = String(req?.method || '').toUpperCase();
  if (UNRULED_ORIGIN_GATE_EXEMPT_METHODS.includes(method)) return false;
  return _hasBrowserEvidence(req);
}

async function _authorizeHttpRequest(req, res, url) {
  const remoteIp = _remoteIpFromReq(req);
  // A request that
  // arrived on a LAN listener is served ONLY as a machine. It is resolved with the legacy resolver —
  // never the owner-session runtime, so a browser cookie cannot become the owner on this ingress —
  // and refused HERE, before the owner-session branch below and before the unruled-loopback shortcut
  // further down, because either one would otherwise let a non-machine caller through. The rule
  // (and the socket mark it reads) is pure and lives in lib/lan-listener.js.
  const lanIngress = _lanIngressModule();
  const lanSocket = lanIngress.isLanIngressSocket(req && req.socket);
  const auth = lanSocket ? await _legacyAuthContextForRequest(req, url) : await _authContextForRequest(req, url);
  req.ctmAuth = auth;
  const lanRefusal = lanIngress.lanMachinesOnlyRefusal(req, auth);
  if (lanRefusal) {
    _auditAuthDecision({
      req,
      auth,
      rule: null,
      decision: lanRefusal,
      route: `${req.method} ${url.pathname}`,
      action: 'lan_machines_only',
    });
    _sendAuthFailure(res, lanRefusal, req);
    return false;
  }

  if (S._microsoftOwnerRuntime && auth?.source === 'microsoft-owner-session') {
    return S._microsoftOwnerServer.authorizeHttpRequest(req, res, url, auth, remoteIp);
  }

  if (!auth.isLoopback) {
    const locked = S.authRateLimiter.isIpLocked(remoteIp);
    if (!locked.ok && !auth.authenticated) {
      const lockedDecision = { status: 429, ...locked };
      _auditAuthDecision({
        req,
        auth,
        rule: { scope: 'read', mutation: false },
        decision: lockedDecision,
        route: `${req.method} ${url.pathname}`,
        action: 'http_ip_lock',
      });
      _sendAuthFailure(res, lockedDecision, req);
      return false;
    }
    if (!locked.ok && auth.authenticated) S.authRateLimiter.recordAuthSuccess(remoteIp);
  }

  const rule = S.getHttpAuthRule(req.method, url.pathname);
  if (!rule && auth.isLoopback) {
    // An unruled route is no longer a free pass for a browser-originated
    // state-changing request. No browser evidence (or a read verb) keeps the pre-change behaviour.
    if (!_unruledLoopbackNeedsOriginGate(req)) return true;
    const unruledOriginDecision = S.authorizeRequestOrigin(req, { mutation: true }, {
      allowedOrigins: await _allowedOriginsForAuth(auth),
    });
    if (unruledOriginDecision.ok) return true;
    const unruledOriginRefusal = { status: 403, code: unruledOriginDecision.code || 'origin_not_allowed' };
    _auditAuthDecision({
      req,
      auth,
      rule: null,
      decision: unruledOriginRefusal,
      route: `${req.method} ${url.pathname}`,
      action: 'http_origin',
    });
    _sendAuthFailure(res, unruledOriginRefusal, req);
    return false;
  }

  const authorizeOptions = { req }; // Req for the standby read-only guard (step-up options retired)
  if (rule?.bootstrapLocal) {
    authorizeOptions.isLocalOrTailnet = S.isLocalOrTailnetRequest(req);
    authorizeOptions.zeroWebauthnCredentials = await _goliveBootstrapZeroWebauthnCredentials();
  }
  const decision = S.authorizeByRule(auth, rule, authorizeOptions);
  if (!decision.ok) {
    if (S.shouldRecordIpAuthFailure(auth, decision)) S.authRateLimiter.recordAuthFailure(remoteIp);
    const responseDecision = !auth.authenticated && auth.source
      ? { ...decision, authSource: auth.source }
      : decision;
    _auditAuthDecision({
      req,
      auth,
      rule,
      decision,
      route: `${req.method} ${url.pathname}`,
      action: 'http_auth',
    });
    _sendAuthFailure(res, responseDecision, req);
    return false;
  }
  if (!auth.isLoopback) S.authRateLimiter.recordAuthSuccess(remoteIp);

  const originDecision = S.authorizeRequestOrigin(req, rule, {
    allowedOrigins: await _allowedOriginsForAuth(auth),
  });
  if (!originDecision.ok) {
    const originAuthDecision = { status: 403, code: originDecision.code || 'origin_not_allowed' };
    _auditAuthDecision({
      req,
      auth,
      rule,
      decision: originAuthDecision,
      route: `${req.method} ${url.pathname}`,
      action: 'http_origin',
    });
    _sendAuthFailure(res, originAuthDecision, req);
    return false;
  }

  const rateDecision = _rateLimitDecision(auth, rule, url.pathname);
  if (!rateDecision.ok) {
    _auditAuthDecision({
      req,
      auth,
      rule,
      decision: rateDecision,
      route: `${req.method} ${url.pathname}`,
      action: 'http_rate_limit',
    });
    _sendAuthFailure(res, rateDecision, req);
    return false;
  }
  if (!auth.isLoopback && rule?.mutation && rule.stepUp === 'remote') {
    _auditAuthDecision({
      req,
      auth,
      rule,
      decision: { ok: true },
      route: `${req.method} ${url.pathname}`,
      action: 'http_step_up_mutation',
    });
  }
  return true;
}

function _sendWsAuthFailure(ws, decision, msgType, sessionId = '') {
  const payload = {
    type: 'auth-error',
    messageType: msgType || '',
    code: decision?.code || 'forbidden',
  };
  // A SCOPE refusal names the scope the
  // rule required, so the phone renders its missing-scope copy from the server's answer instead of
  // hard-coding one per verb — the same additive field the HTTP envelope refusal carries
  // (lib/api/remote-sessions/parts/01-functions.js). The rule is read HERE rather than passed in, so
  // all three call sites keep the exact call text the WS refusal tests pin, and it is refusal-ONLY, so
  // every other code's payload keeps its earlier key set byte-for-byte.
  if (payload.code === 'insufficient_scope') {
    const requiredScope = typeof S !== 'undefined' && typeof S.getWsAuthRule === 'function'
      ? S.getWsAuthRule(msgType)?.scope
      : null;
    if (requiredScope) payload.required_scope = requiredScope;
  }
  // Name the session the REFUSED message carried (the hub's refusal counter keys on it).
  // Callers with no session in hand keep the payload byte-identical to before this change.
  if (sessionId) payload.id = String(sessionId);
  try { wsOutbound._wsSend(ws, JSON.stringify(payload)); } catch {}
}

function _closeWsAuthRevalidationFailure(ws, code, reason, msgType) {
  const auth = ws.auth || { authenticated: false, scopes: new Set() };
  const decision = { ok: false, status: 401, code };
  _auditAuthDecision({
    req: ws._ctmRequest || null,
    auth,
    rule: S.getWsAuthRule(msgType),
    decision,
    wsType: msgType || '',
    action: 'ws_auth_revalidate',
  });
  _sendWsAuthFailure(ws, decision, msgType);
  try { ws.close(4004, reason || code); } catch {}
}

function _staticInputLaneResult(value) {
  return value;
}

// ── CREDENTIAL ROTATION/REVOCATION CLOSES EVERY PEER TYPE — ONE INVARIANT ─────────────────────────
//
// A review finding: `_revalidateWsAuth` (below) re-checks ONE credential type — the phone's
// device-token, plus the owner session through the Microsoft runtime — and every other authenticated
// socket answers `_staticInputLaneResult(true)` forever. A pooled peer, a hub peer, a relay/reach peer
// whose credential a rotation or revocation has invalidated therefore kept its authority until the
// process happened to restart.
//
// The socket types this process admits (lib/auth-context.js `resolveAuthContext`, plus the WS ticket
// and the loopback shortcut) and how each one's credential can stop being valid:
//
//   owner            — the Microsoft owner session (`_microsoftOwnerRuntime.revalidateSocket`), which
//                      already re-checks the session against the store on every owner action;
//   device-token     — lib/mobile-auth-device-tokens.js: the row is REVOKED or EXPIRED (rotation of
//                      the phone credential is a revocation + re-issue);
//   machine-pool     — lib/machine-pool.js: the peer is no longer a machine of this pool (a removal),
//                      or the pool itself is gone; the secret's own ROTATION keeps the previous secret
//                      accepted for the grace window, so a rotation alone does not invalidate a peer;
//   sync-peer-token  — the env-leg CTM_SYNC_PEER_TOKEN(S); it is read from the process env, so its
//                      "rotation" IS a restart and there is nothing to compare at runtime;
//   pool-uplink /    — a reach grant / pool uplink; the grant is bound to the dial that presented it
//   reach-grant        and the tunnel is torn down with the link, so it is not a stored credential;
//   loopback / local — no credential at all (the loopback trust rule); nothing to revoke;
//   ws_ticket        — single-use, consumed at the upgrade (lib/api/../_consumeWsAuthTicket).
//
// `_wsCredentialRevoked` is that whole enumeration in ONE place. `closeSocketsForRevokedCredentials`
// applies it to a socket set (the sweep); the per-message revalidation path applies it to the socket it
// is about to serve. Rotation call sites (the device-revocation door in `handleHttpRequest` below, and
// any future pool-rotation hook) call the sweep instead of a device-only helper.

/**
 * The credential kind a socket's auth context names — the enumeration documented above. `'unauthenticated'`
 * for a socket that never authenticated (it holds no credential to revoke) and `'other'` for a shape this
 * build does not know (fail-OPEN on purpose: the sweep closes only where it can name the revocation, and
 * an unknown future source must not have its sockets dropped by a build that cannot read it).
 */
function _wsCredentialKind(ws) {
  const auth = ws && ws.auth;
  if (!auth || auth.authenticated !== true) return 'unauthenticated';
  if (auth.principal && auth.principal.kind === 'owner') return 'owner';
  if (auth.source === 'device-token') return 'device-token';
  if (auth.source === 'machine-pool') return 'machine-pool';
  if (auth.source === 'sync-peer-token') return 'sync-peer-token';
  if (auth.source === 'pool-uplink' || auth.source === 'reach-grant') return 'reach';
  if (auth.isLoopback === true) return 'loopback';
  return 'other';
}

/**
 * ONE question, asked of ONE socket: is the credential that admitted it still valid? Async because the
 * device store is; every other kind answers synchronously. Returns `{ok, kind, code?, reason?}` — `ok:true`
 * means "this build has no evidence the credential died", never "the credential was re-proved".
 */
async function _wsCredentialRevoked(ws, now = Date.now()) {
  const auth = ws && ws.auth;
  const kind = _wsCredentialKind(ws);
  if (kind === 'unauthenticated' || kind === 'loopback' || kind === 'other' || kind === 'reach' || kind === 'sync-peer-token') {
    return { ok: true, kind };
  }
  if (kind === 'owner') {
    const runtime = S._microsoftOwnerRuntime;
    const live = runtime && typeof runtime.revalidateSocket === 'function' ? !!runtime.revalidateSocket(ws) : false;
    return live
      ? { ok: true, kind }
      : { ok: false, kind, code: 'owner_session_invalid', reason: 'Owner session is no longer valid' };
  }
  if (kind === 'device-token') {
    let device = null;
    try {
      device = await runCtm._readMobileAuthStore('getDeviceToken', auth.deviceId);
    } catch {
      return { ok: false, kind, code: 'device_token_lookup_failed', reason: 'Device token unavailable' };
    }
    if (!device) return { ok: false, kind, code: 'device_token_not_found', reason: 'Device token revoked' };
    if (device.revoked_at) return { ok: false, kind, code: 'device_token_revoked', reason: 'Device token revoked' };
    const absoluteDeadline = Number(device.created_at || 0)
      ? Number(device.created_at || 0) + S.mobileAuthStore.deviceTokenAbsoluteMaxMs()
      : 0;
    if ((absoluteDeadline && now >= absoluteDeadline) || (Number(device.expires_at || 0) && Number(device.expires_at || 0) <= now)) {
      return { ok: false, kind, code: 'device_token_expired', reason: 'Device token expired' };
    }
    return { ok: true, kind };
  }
  // machine-pool: the peer is admitted by the pool secret AND by being a machine OF this pool. A
  // removal (the revocation event for a peer) must close its sockets; a secret ROTATION keeps the
  // previous secret valid for the grace window (lib/machine-pool-rotation.js), so it is deliberately
  // NOT a closure trigger here — the peer keeps working exactly as long as its credential does.
  const peerId = String(auth.peerInstanceId || auth.peer_instance_id || '').trim();
  if (!peerId) return { ok: true, kind };
  let pool = null;
  try {
    pool = require('../../lib/machine-pool').getMachinePool();
  } catch {
    pool = null; // expected: an unreadable pool names no members ⇒ nothing to compare (see _wsCredentialKind)
  }
  if (!pool || typeof pool.isMember !== 'function') return { ok: true, kind };
  if (pool.isMember(peerId)) return { ok: true, kind };
  return { ok: false, kind, code: 'peer_not_pool_member', reason: 'The peer is no longer a machine of this pool' };
}

/**
 * THE SWEEP — one explicit invariant, one code path, called on rotation/revocation and available to the
 * periodic sweeper. Every socket in `S.wss.clients` (or an injected set, for a focused test) is asked
 * `_wsCredentialRevoked`; the refused ones are closed with 4004 and audited exactly like the
 * device-token revalidation failure always was. Returns the number closed.
 */
async function closeSocketsForRevokedCredentials(reason, options = {}) {
  const sockets = options.sockets || (S.wss && S.wss.clients) || [];
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const label = String(reason || 'credential_revoked');
  let closed = 0;
  for (const ws of [...sockets]) {
    const verdict = await _wsCredentialRevoked(ws, now);
    if (verdict.ok) continue;
    closed += 1;
    _closeWsAuthRevalidationFailure(ws, verdict.code, verdict.reason, '');
    console.warn(`[ws-auth] closed a ${verdict.kind} socket: ${label} (${verdict.code})`);
  }
  return closed;
}

/**
 * THE REVOCATION DOOR — one closure, built in one place, attached at BOTH doors that learn a credential
 * died: this file's own `handleMobileAuthApi` call below AND server/init/14.js's `mobileAuthContext` (both
 * are reached by lib/mobile-auth-api.js's five revocation calls: revoke-all, device PATCH/DELETE,
 * revoke-self, duplicate-token cleanup). Two steps, in this order: the device door's own by-id closure
 * first (it is what purges the outstanding WS tickets), then the ONE credential sweep over every
 * authenticated socket (`closeSocketsForRevokedCredentials`). Building it here — rather than inlining the
 * same two lines at each door — is what makes "every door closes every peer type" a single fact a test
 * can hold, instead of a rule each new door has to remember.
 *
 * The sweep is fire-and-forget: the caller (`options.onDeviceRevoked(ids)` in lib/mobile-auth-api.js) is
 * synchronous, and a failed read must not fail the revocation itself — the per-message path re-asks the
 * same question on the next frame.
 */
function onDeviceRevokedClosure(closeByDeviceIds) {
  return (deviceIds) => {
    if (typeof closeByDeviceIds === 'function') closeByDeviceIds(deviceIds);
    closeSocketsForRevokedCredentials('device_revoked').catch(() => {
      /* expected: the by-id closure above already ran; the per-message path retries the verdict */
    });
  };
}

function _revalidateWsAuth(ws, msgType) {
  const auth = ws.auth || {};
  if (auth.principal?.kind === 'owner') {
    return S._microsoftOwnerRuntime
      ? S._microsoftOwnerRuntime.revalidateSocket(ws)
      : false;
  }
  if (!auth.authenticated || auth.isLoopback || !auth.deviceId || auth.source !== 'device-token') {
    return _staticInputLaneResult(true);
  }
  const now = Date.now();
  if (now - Number(ws._lastAuthRevalidatedAt || 0) < S.WS_AUTH_REVALIDATE_INTERVAL_MS) {
    return _staticInputLaneResult(true);
  }
  ws._lastAuthRevalidatedAt = now;
  return (async () => {
  let device;
  try {
    device = await runCtm._readMobileAuthStore('getDeviceToken', auth.deviceId);
  } catch {
    _closeWsAuthRevalidationFailure(ws, 'device_token_lookup_failed', 'Device token unavailable', msgType);
    return false;
  }
  if (!device) {
    _closeWsAuthRevalidationFailure(ws, 'device_token_not_found', 'Device token revoked', msgType);
    return false;
  }
  if (device.revoked_at) {
    _closeWsAuthRevalidationFailure(ws, 'device_token_revoked', 'Device token revoked', msgType);
    return false;
  }
  const absoluteDeadline = Number(device.created_at || 0)
    ? Number(device.created_at || 0) + S.mobileAuthStore.deviceTokenAbsoluteMaxMs()
    : 0;
  const hardExpiresAt = absoluteDeadline || Number(device.expires_at || 0) || 0;
  if ((absoluteDeadline && now >= absoluteDeadline) || (Number(device.expires_at || 0) && Number(device.expires_at || 0) <= now)) {
    _closeWsAuthRevalidationFailure(ws, 'device_token_expired', 'Device token expired', msgType);
    return false;
  }
  if (ws.readyState !== 1 || ws.auth !== auth) return false;
  const refreshedAuth = {
    ...auth,
    scopes: new Set(S.mobileAuthStore.parseScopes(device.scopes)),
    tokenLabel: device.label || auth.tokenLabel,
    hardExpiresAt: hardExpiresAt || auth.hardExpiresAt || null,
    repairSoon: absoluteDeadline ? (absoluteDeadline - now) <= (7 * 24 * 60 * 60 * 1000) : !!auth.repairSoon,
  };
  S.wsDeviceCredentialProof.transferDeviceCredentialProof(auth, refreshedAuth);
  ws.auth = refreshedAuth;
  return true;
  })();
}

// `sessionId` is the session the message named (`msg.id || msg.sessionId`), passed in by the dispatch
// site; it names the refusal diagnostic AND the session-sync rate bucket.
function _authorizeWsMessageValidated(ws, msgType, sessionId = '') {
  const auth = ws.auth || { authenticated: false, scopes: new Set() };
  const ownerDecision = auth.principal?.kind === 'owner'
    ? S._microsoftOwnerRuntime?.authorizeWs(auth, {
      ownerHandshakeVerified: ws._ctmOwnerHandshakeVerified === true,
    }, msgType)
    : null;
  const rule = ownerDecision ? ownerDecision.rule : S.getWsAuthRule(msgType);
  // The WS-message fallback is deliberately UNCHANGED. Every socket that
  // reaches here already ran the mutating browser-origin gate at its handshake
  // (server/init/08.js:353 `S.authorizeRequestOrigin(req, { mutation: true }, …)` — no rule
  // required), and a WS message carries no HTTP method for a verb-based gate to read. The
  // per-message `ws._ctmRequest` is the upgrade request, so a page from another local origin is
  // already refused before a single message is dispatched.
  if (!rule && auth.isLoopback) return true;
  const decision = ownerDecision || S.authorizeByRule(auth, rule);
  require('../../lib/api/reach').noteWsDecision(auth, msgType, decision);
  if (!decision.ok) {
    _auditAuthDecision({
      req: ws._ctmRequest || null,
      auth,
      rule,
      decision,
      wsType: msgType,
      action: 'ws_auth',
    });
    _sendWsAuthFailure(ws, decision, msgType, sessionId);
    return false;
  }
  const rateDecision = _rateLimitDecision(auth, rule, msgType, sessionId);
  if (!rateDecision.ok) {
    _auditAuthDecision({
      req: ws._ctmRequest || null,
      auth,
      rule,
      decision: rateDecision,
      wsType: msgType,
      action: 'ws_rate_limit',
    });
    // A `receipt`-kind refusal is lossy telemetry — the sender takes no action on the
    // reply (the page has no `auth-error` handler; the hub only routes the frame back down to the
    // page), so answering it is pure tunnel cost. Drop it silently and count it by kind instead. The
    // audit row above and the refusal note below are unchanged, and every other kind is byte-identical.
    if (rateDecision.kind === RATE_KIND_RECEIPT) {
      _noteWsSilentRateLimitDrop(rateDecision.kind);
    } else {
      _sendWsAuthFailure(ws, rateDecision, msgType, sessionId);
    }
    // The refusal names the session the message named (empty sessionId is a no-op).
    const scopes = auth.scopes;
    const isPeerControl = scopes instanceof Set
      ? scopes.has('peer-control')
      : Array.isArray(scopes) && scopes.includes('peer-control');
    _noteWsMessageRateLimited(sessionId, msgType, rateDecision.kind, isPeerControl ? 'peer' : (auth.principal?.kind || 'device'));
    return false;
  }
  if (!auth.isLoopback && rule?.mutation && rule.stepUp === 'remote') {
    _auditAuthDecision({
      req: ws._ctmRequest || null,
      auth,
      rule,
      decision: { ok: true },
      wsType: msgType,
      action: 'ws_step_up_mutation',
    });
  }
  return true;
}

function _authorizeWsMessage(ws, msgType, sessionId = '') {
  const revalidation = _revalidateWsAuth(ws, msgType);
  const thenValidated = (ok) => (ok ? _authorizeWsMessageValidated(ws, msgType, sessionId) : false);
  // The periodic revalidation covers EVERY authenticated PEER TYPE, not only the phone. `_revalidateWsAuth`
  // above keeps its own two rules (the owner session, and the device token — which it also REFRESHES, so
  // it must stay the one that runs for them); `_wsCredentialRevoked` is asked about the peer types it has
  // no rule for, so a pooled/hub/relay socket whose credential a rotation or revocation invalidated is
  // refused here too. ONE invariant — the same function the rotation sweep calls.
  const kind = _wsCredentialKind(ws);
  const needsPeerCheck = kind !== 'owner' && kind !== 'device-token' && kind !== 'unauthenticated';
  const chained = (ok) => {
    if (!ok) return false;
    if (!needsPeerCheck) return thenValidated(true);
    return Promise.resolve(_wsCredentialRevoked(ws)).then((verdict) => {
      if (verdict.ok) return thenValidated(true);
      _closeWsAuthRevalidationFailure(ws, verdict.code, verdict.reason, msgType);
      return false;
    });
  };
  return revalidation && typeof revalidation.then === 'function' ? revalidation.then(chained) : chained(revalidation);
}

function _authorizeCloudflareAccessRequest(req, res, url) {
  const decision = S.cloudflareAccessVerifier.verifyRequestSync(req, { isLocalhost });
  if (decision.ok) {
    req.ctmCloudflareAccess = decision.skipped ? null : decision;
    return true;
  }
  const authDecision = { status: 403, code: decision.code || 'cloudflare_access_denied' };
  _auditAuthDecision({
    req,
    auth: null,
    rule: { scope: 'read', mutation: false },
    decision: authDecision,
    route: `${req.method} ${url.pathname}`,
    action: 'http_cloudflare_access',
  });
  _sendAuthFailure(res, authDecision, req);
  return false;
}

function isLikelyMobileBrowserUserAgent(userAgent) {
  const ua = String(userAgent || '');
  return /\b(iPhone|iPod|iPad|Windows Phone|IEMobile|BlackBerry|Opera Mini)\b/i.test(ua) ||
    (/\bAndroid\b/i.test(ua) && /\bMobile\b/i.test(ua)) ||
    /\bMobile\/[A-Z0-9]+\s+Safari\//i.test(ua);
}

function shouldRedirectDevTunnelRootToMobile(req, url) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  if (url.pathname !== '/') return false;
  if (S._microsoftOwnerRuntime?.status().configured) return false;
  // Classify by the forwarded headers, not the direct Host — a real tunnel request
  // arrives on loopback with Host: localhost, so a Host test never redirects.
  if (S.classifyTunnelRequest(req).kind !== 'tunnel') return false;
  return isLikelyMobileBrowserUserAgent(req.headers['user-agent']);
}

// Wrapper: a synchronous throw anywhere in request routing (e.g. a SQLite
// write-lock-busy raised on an unguarded read path) must never reach
// process.on('uncaughtException') and crash-loop the server. Catch it, log it,
// and return 500. Async route errors are handled by their own promise chains.
async function handleHttpRequest(req, res) {
  try {
    return await S._mainDbCensus.runInRequestZone({
      method: req?.method,
      pathname: String(req?.url || '').split('?')[0],
    }, () => _handleHttpRequest(req, res));
  } catch (err) {
    try {
      console.error('[http] uncaught request error:', req && req.method, req && req.url, (err && err.stack) || err);
    } catch { /* logging must not throw */ }
    try {
      if (!res.headersSent) {
        const unavailable = err?.code === 'CTM_REQUEST_CONTROL_UNAVAILABLE';
        res.writeHead(unavailable ? 503 : 500, {
          'Content-Type': 'application/json',
          ...(unavailable ? { 'Retry-After': '1' } : {}),
        });
        res.end(JSON.stringify(unavailable
          ? {
            error: 'temporarily_unavailable',
            code: 'CTM_REQUEST_CONTROL_UNAVAILABLE',
            deferred: true,
            retry: true,
          }
          : { error: 'internal_error' }));
      } else {
        res.end();
      }
    } catch { /* response may already be torn down */ }
  }
}

// Dev-role live static reload.
// Kept OUTSIDE _handleHttpRequest (frozen, shrink-only) so the frozen
// function's call site never grows past `const data = await
// _resolveStaticAssetBytes(requestAssetPath);` regardless of how this logic
// evolves. Only ever does disk I/O for a non-primary instance with
// CTM_STATIC_LIVE_RELOAD on — see resolveStaticBytesSource for the
// primary-role gate (primary NEVER touches disk here).
//
// The user public/ overlay is probed FIRST. It is a boot-time
// snapshot too (server/init/01.js), so this stays a memory read on every role and the primary-role gate is
// untouched: a file present in the overlay REPLACES the release public/ file of the same
// path (no manifest, no merge), and the snapshot's own `get` keeps the identical
// traversal guard (`..`/NUL/non-normalized paths resolve to null — never a disk join).
async function _resolveStaticAssetBytes(requestAssetPath) {
  const overlayEntry = S._overlayStaticAssets?.get(requestAssetPath);
  if (overlayEntry) return overlayEntry;
  const bootEntry = S._bootStaticAssets.get(requestAssetPath);
  if (S.INSTANCE_TAG === 'primary' || !S.CTM_STATIC_LIVE_RELOAD_ENABLED) return bootEntry;
  const normalized = path.posix.normalize(requestAssetPath);
  if (normalized !== requestAssetPath || normalized.split('/').includes('..')) return bootEntry;
  const absolute = path.join(S.__dirname, 'public', normalized);
  let diskStat = null;
  try {
    diskStat = await fs.promises.stat(absolute);
  } catch { /* expected: file absent or unreadable on disk — fall back to boot bytes */ }
  const decision = S.resolveStaticBytesSource({
    isPrimaryRole: false,
    bootEntry,
    diskStat,
    flag: S.CTM_STATIC_LIVE_RELOAD_ENABLED,
    bootTimeMs: S._bootStaticAssetsTime,
  });
  if (decision.source !== 'disk') return bootEntry;
  try {
    return await fs.promises.readFile(absolute);
  } catch {
    return bootEntry; // expected: file removed between stat and read — fall back to boot bytes
  }
}

async function _dispatchAuthorizedHttpHandler(req, res, url, dispatch) {
  return S._microsoftOwnerServer
    ? S._microsoftOwnerServer.dispatchAuthorizedHttpHandler(req, res, url, dispatch)
    : dispatch();
}

async function _dispatchAuthorizedApiRequest(req, res, url) {
  if (await _dispatchAuthorizedHttpHandler(req, res, url,
    () => S.apiRouter.dispatchApi(req, res, url, { phase: 'api-authorized-early' }))) return;

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origEnd = res.end.bind(res);
    res.end = function(data) {
      origEnd(data);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const resourceParts = url.pathname.replace(/^\/api\//, '').split('/');
        const resource = resourceParts[0];
        let resourceId = '';
        try {
          resourceId = decodeURIComponent(resourceParts[1] || '');
        } catch (error) {
          S.errorSink.report('data-changed-resource-id-decode', error, {
            method: req.method,
            resource,
          });
        }
        sessionPayload.broadcastDataChanged(resource, req.method, resourceId);
      }
    };
  }
  const handled = await _dispatchAuthorizedHttpHandler(req, res, url,
    () => S.handlePromptApi(req, res, url, { desktop: S._desktopIndex }));
  if (handled !== false) return;
  const reviewHandled = await _dispatchAuthorizedHttpHandler(req, res, url,
    () => S.handleReviewApi(req, res, url));
  if (reviewHandled !== false) return;
  const feedbackHandled = await _dispatchAuthorizedHttpHandler(req, res, url, () => S.handleFeedbackApi(req, res, url, {
    db: S.dbModule.getDb(),
    memdaClient: S.memdaClient,
    remoteFeedbackClient: S.remoteFeedbackClient,
    telemetry: S.telemetry,
  }));
  if (feedbackHandled !== false) return;
  if (await _dispatchAuthorizedHttpHandler(req, res, url,
    () => S.apiRouter.dispatchApi(req, res, url))) return;
  await _dispatchAuthorizedHttpHandler(req, res, url, () => runtimeDev.handleApi(req, res, url));
}

// A constant-time compare for the legacy shared token. sha256 both sides first, so the
// buffers timingSafeEqual sees are always 32 bytes regardless of the caller's input length.
function _legacyTokenEquals(presented, configured) {
  const a = crypto.createHash('sha256').update(String(presented == null ? '' : presented), 'utf8').digest();
  const b = crypto.createHash('sha256').update(String(configured == null ? '' : configured), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

// The legacy `?token=` page redirect, kept OUTSIDE the frozen `_handleHttpRequest`. The
// compare is deliberately INSIDE the loopback branch — a remote/tunnel caller's token is never
// compared at all, so there is no timing oracle to harvest — and it is constant-time
// (`_legacyTokenEquals`). A loopback caller with the right token is redirected to the clean URL and
// minted the `ctm_token` cookie exactly as before; for anyone else the URL is left untouched and no
// response is written (the caller falls through to the normal wall).
function _redirectLegacyToken(req, res, url) {
  const token = url.searchParams.get('token');
  if (!token) return false;
  if (S.staticApi.isApiPath(url.pathname)) return false;
  // The legacy shared token only authorizes LOOPBACK (local) access — it is deliberately disabled for
  // remote/tunnel requests (auth-context.js -> `legacy-remote-disabled`). Persisting it as the
  // `ctm_token` cookie over the tunnel does nothing useful AND clobbers a paired phone's device-token
  // cookie (same name, 1-year Max-Age), permanently breaking remote writes with
  // `legacy_remote_disabled`; the loopback test therefore also gates the compare itself.
  const remote = S.shouldForceRemoteForTest(req) || !isLocalhost(req);
  // Remote: never compare (no oracle), never mint a cookie — but still strip the token from the URL
  // so the shared secret does not linger in the address bar, history or proxy logs.
  if (!remote && !_legacyTokenEquals(token, S.config.token)) return false;
  url.searchParams.delete('token');
  const cleanUrl = url.pathname + (url.search || '') + (url.hash || '');
  const headers = { 'Location': cleanUrl };
  if (remote) {
    res.writeHead(302, headers);
    res.end();
    return true;
  }
  const secureAttr = req.socket?.encrypted ? '; Secure' : '';
  headers['Set-Cookie'] = `ctm_token=${token}; HttpOnly${secureAttr}; SameSite=Strict; Path=/; Max-Age=31536000`;
  res.writeHead(302, headers);
  res.end();
  return true;
}

async function _handleHttpRequest(req, res) {
  const _httpStartedAt = S._perfDebug ? Date.now() : 0;
  if (S._isShuttingDown) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Connection': 'close' });
    res.end(JSON.stringify({ error: 'server_shutting_down' }));
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  if (S._perfDebug) {
    res.on('finish', () => {
      const dur = Date.now() - _httpStartedAt;
      if (dur > 100) {
        console.warn(`[perf] http ${req.method} ${url.pathname} took ${dur}ms`);
      }
    });
  }
  S.applySecurityHeaders(req, res, { pathname: url.pathname });
  try { S.recordMicrosoftDevTunnelTraffic(req, res, { configDir: S.CONFIG_DIR }); } catch {}
  if (!await _lanIngressGate(req, res, url)) return;

  if (await S.apiRouter.dispatchApi(req, res, url, { phase: 'liveness' })) return;

  // If token is in URL query param for a page request, set cookie and redirect to clean URL.
  // The compare is loopback-gated and constant-time; see _redirectLegacyToken.
  if (_redirectLegacyToken(req, res, url)) return;

  // Agent telemetry and hook ingestion remains outside the /api/ auth wall,
  // after token query cleanup and behind its localhost-only route owner.
  if (await S.apiRouter.dispatchApi(req, res, url, { phase: 'ingest' })) return;

  // API routes
  if (S.staticApi.isApiPath(url.pathname)) {
    if (!_authorizeCloudflareAccessRequest(req, res, url)) return;
    if (await S.apiRouter.dispatchApi(req, res, url, { phase: 'api-cloudflare' })) return;

    if (S.isMobileAuthPublicEndpoint(req.method, url.pathname)) {
      S.handleMobileAuthApi(req, res, url, {
        db: S.dbModule.getDb(),
        auth: null,
        readStore: runCtm._readMobileAuthStore,
        validatePairingOrigin: stateSync._validatePairingOriginHealth,
        connectedDeviceIds: stateSync.connectedDeviceIdsSnapshot,
        // ROTATION/REVOCATION CLOSES EVERY PEER TYPE. The device door's own by-id closure stays first
        // (it is what purges the outstanding WS tickets), and the ONE credential invariant then sweeps
        // every authenticated socket — the phone's device token AND each peer type a revocation
        // invalidated (see `closeSocketsForRevokedCredentials`). server/init/14.js's `mobileAuthContext`
        // attaches the SAME closure, so no revocation door can close only the phone's socket.
        onDeviceRevoked: onDeviceRevokedClosure(stateSync.closeWsForDeviceIds),
      }).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not_found' }));
        }
      }).catch((err) => {
        getMemda._endApiDispatchError(res, err, 'auth_error');
      });
      return;
    }

    if (!await _authorizeHttpRequest(req, res, url)) return;
    await _dispatchAuthorizedApiRequest(req, res, url);
    return;
  }

  if (shouldRedirectDevTunnelRootToMobile(req, url)) {
    res.writeHead(302, {
      'Location': `/m/${url.search || ''}`,
      'Cache-Control': 'no-cache',
    });
    res.end();
    return;
  }
  if (await S.apiRouter.dispatchApi(req, res, url, { phase: 'static' })) return;
  await S.staticApi.handleStaticRequest(req, res, url);
}
exports._runWalCheckpointOnce = _runWalCheckpointOnce;
exports._createBoundedPruneRunner = _createBoundedPruneRunner;
exports.getTokenFromCookie = getTokenFromCookie;
exports.getCookie = getCookie;
exports.getAuthToken = getAuthToken;
exports.isLocalhost = isLocalhost;
exports._warnDeviceTokenLookupFailure = _warnDeviceTokenLookupFailure;
exports._legacyAuthContextForRequest = _legacyAuthContextForRequest;
exports._authContextForRequest = _authContextForRequest;
// The LAN ingress readers — server/init/08.js's WebSocket entry uses the
// same two predicates the HTTP gate above uses.
exports._isLanIngressRequest = _isLanIngressRequest;
exports._lanMachinesOnlyRefusal = _lanMachinesOnlyRefusal;
// The deny-by-default LAN gate `_handleHttpRequest` calls before every dispatch.
exports._lanIngressGate = _lanIngressGate;
exports._allowedOriginsForAuth = _allowedOriginsForAuth;
exports._normalizeAuthFailureSource = _normalizeAuthFailureSource;
exports._isTransientAuthFailureSource = _isTransientAuthFailureSource;
exports._cleanupWsAuthTickets = _cleanupWsAuthTickets;
exports._cloneAuthForWsTicket = _cloneAuthForWsTicket;
exports._createWsAuthTicket = _createWsAuthTicket;
exports._wsTicketFromRequest = _wsTicketFromRequest;
exports._consumeWsAuthTicket = _consumeWsAuthTicket;
exports._purgeWsAuthTicketsForDeviceIds = _purgeWsAuthTicketsForDeviceIds;
exports._sendAuthFailure = _sendAuthFailure;
exports._remoteIpFromReq = _remoteIpFromReq;
exports._auditAuthDecision = _auditAuthDecision;
exports._rateLimitDecision = _rateLimitDecision;
exports._noteWsMessageRateLimited = _noteWsMessageRateLimited;
exports.getWsSilentRateLimitDrops = getWsSilentRateLimitDrops;
exports._goliveBootstrapZeroWebauthnCredentials = _goliveBootstrapZeroWebauthnCredentials;
exports._authorizeHttpRequest = _authorizeHttpRequest;
exports._sendWsAuthFailure = _sendWsAuthFailure;
exports._closeWsAuthRevalidationFailure = _closeWsAuthRevalidationFailure;
exports._staticInputLaneResult = _staticInputLaneResult;
// The credential-rotation closure invariant (a review finding): the socket-type enumeration,
// the per-socket verdict, and the one sweep. Exported so the rotation doors and the focused test share
// ONE implementation.
exports._wsCredentialKind = _wsCredentialKind;
exports._wsCredentialRevoked = _wsCredentialRevoked;
exports.closeSocketsForRevokedCredentials = closeSocketsForRevokedCredentials;
// The revocation door both wiring points use (server/parts/11-authorize-ws.js's own `handleMobileAuthApi`
// call and server/init/14.js's `mobileAuthContext`): by-id closure first, then the credential sweep.
exports.onDeviceRevokedClosure = onDeviceRevokedClosure;
exports._revalidateWsAuth = _revalidateWsAuth;
exports._authorizeWsMessageValidated = _authorizeWsMessageValidated;
exports._authorizeWsMessage = _authorizeWsMessage;
exports._authorizeCloudflareAccessRequest = _authorizeCloudflareAccessRequest;
exports.isLikelyMobileBrowserUserAgent = isLikelyMobileBrowserUserAgent;
exports.shouldRedirectDevTunnelRootToMobile = shouldRedirectDevTunnelRootToMobile;
exports.handleHttpRequest = handleHttpRequest;
exports._resolveStaticAssetBytes = _resolveStaticAssetBytes;
exports._legacyTokenEquals = _legacyTokenEquals;
exports._redirectLegacyToken = _redirectLegacyToken;
exports._dispatchAuthorizedHttpHandler = _dispatchAuthorizedHttpHandler;
exports._dispatchAuthorizedApiRequest = _dispatchAuthorizedApiRequest;
exports._handleHttpRequest = _handleHttpRequest;
