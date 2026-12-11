'use strict';

// The H side ("the
// granting, outbound-only machine") of a reverse reach link — the dial loop.
//
//   What H is   H dials a WebSocket TO B (`ws://<b>/api/reach/attach`) carrying the REACH ATTACH
//               TOKEN B minted for it. Inside that WebSocket rides one h2c session on which H is the
//               HTTP/2 SERVER (lib/reach-ingress.js `serveLink`). H therefore still opens every TCP
//               connection in the pair: the machine behind the NAT is the one that dials out.
//
//   One loop per grant that still deserves one: has an `attachToken`, and is not revoked, orphaned or
//   expired. `kick(grantId)` (re)starts that loop; `close(grantId, code, reason)` stops it for good
//   and closes the link in the same tick.
//
//   Pitfall A: `createWebSocketStream(ws)` is called SYNCHRONOUSLY at
//   construction and its duplex is handed to `serveLink` in the same tick — never from `'open'`. B
//   accepts the upgrade and immediately writes the HTTP/2 client preface, so a wrapper created one
//   tick later loses those bytes and B tears the session down with GOAWAY code 2.
//
//   Timeouts: a 25 s ping with a 2-missed-pong teardown (the lib/relay-client.js precedent), and a
//   full-jitter reconnect between 1 s and 60 s. `now`, `setTimeout`, `clearTimeout` and `random` are
//   injected so a unit test drives every one of them without sleeping.
//
// Expiry is checked on the ping tick and before each dial attempt rather than armed as a timer: a
// 30-day expiry exceeds setTimeout's 32-bit ceiling (2^31-1 ms ≈ 24.8 days), so a long timer would
// fire immediately. A live link pings every 25 s, so an expired grant closes within one tick.
//
// Leaf module: node built-ins plus `ws` and lib/reach-ingress.js.

const { WebSocket: DefaultWebSocket, createWebSocketStream: defaultCreateWebSocketStream } = require('ws');
const { serveLink: defaultServeLink } = require('./reach-ingress');
// The wake / network-change monitor, the same module the box-side relay client runs.
// This is the open-source copy in `packages/shared/network/` (the packed relay plugin keeps its own byte-equal
// twin inside its runtime package, guarded by its link-watch test); node built-ins only.
const { createLinkWatch } = require('@memda/shared/network/link-watch');
// the attach WS is a mesh dial, pinned direct while a proxy is active so a
// peer dial is never hairpinned through it. No active proxy ⇒ the helper returns {}.
const { wsDirectAgentOption } = require('@memda/shared/network/egress-proxy');
// The ONE pin
// rule for every machine-row dial, reused here so the reach dialer's WebSocket obeys it like every
// other LAN dial in the tree. `isPrivateLanHost` is the same predicate `peerWsOptions` applies when no
// test seam is passed; `rowForOrigin` finds the row that owns a dial url's ORIGIN.
const { peerWsOptions, rowForOrigin, isPrivateLanHost } = require('./peer-transport');

const PING_INTERVAL_MS = 25_000;
const MAX_MISSED_PONGS = 2;
// Steady-state pings stay exactly as they are. The monitor below detects the two events
// that mean "the world moved" — a timer gap (the machine was suspended) or a changed interface
// map — and probes at once with a 3 s deadline, instead of leaving the link blind for the 50 s
// two missed 25 s pongs would take.
const WAKE_TICK_MS = 5_000;
const WAKE_GAP_MS = 15_000;
const WAKE_PONG_DEADLINE_MS = 3_000;
// Low-connectivity: the wake probe's
// pong deadline follows the peer's measured RTO (2 RTO, ceiling 10 s) when this machine measures a link
// to the row the dial url belongs to; the constant above stays the floor.
const WAKE_PONG_BUDGET = Object.freeze({ rtts: 2, ceilingMs: 10_000 });
const lqWiring = require('./link-quality-wiring');

/** The wake-probe deadline for a loop dialled at `url` (WAKE_PONG_DEADLINE_MS when unmeasured). */
function wakePongDeadlineMs(url) {
  let machineId = '';
  try {
    const row = url ? _registryRowForUrl(url) : null;
    machineId = row && row.instanceId ? String(row.instanceId) : '';
  } catch {
    machineId = ''; // expected: an unreadable registry measures nothing — the floor is the answer
  }
  return lqWiring.linkBudgetMs(machineId, WAKE_PONG_DEADLINE_MS, WAKE_PONG_BUDGET);
}
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const MAX_BACKOFF_EXPONENT = 30;
// While the caller reports a candidate
// PROVEN but the link is not up, the reconnect ladder is capped at this — a few seconds, never the 60 s
// ceiling — so a proven origin is retried promptly instead of once a minute. `deps.maxBackoffMs` (a
// number or a reader) is the seam; the pool uplink passes the reader.
const PROVEN_BACKOFF_MAX_MS = 3_000;
// While a candidate for this grant is
// PROVEN, no single candidate may hold the loop for the whole handshake budget. A dead LAN gateway
// ACCEPTS every TCP connect — a connect is never success, only the TLS handshake plus the attach
// counts — so a LAN-first roster whose LAN origin is dead would otherwise sit out `handshakeTimeout`
// (REACH_DIAL_HANDSHAKE_MS = 10 s, or the granted peer's RTO budget) before the relay is even tried.
// With
// this budget the never-opened socket is killed at 3 s and the NEXT candidate is dialled AT ONCE
// (`immediateRedial`, no ladder rung), so a dead-LAN-first list reaches the relay in ~3 s. It is only
// in force while a candidate is PROVEN (`_provenCandidate`); with nothing proven the full handshake
// budget stands, so a merely slow origin is never cut off.
const CANDIDATE_CONNECT_MS = 3_000;
// The attach dial's opening handshake is
// bounded — ws hands `handshakeTimeout` to http.request's `timeout`, so the kernel's SYN retries
// (131 s on Linux) can never hold the loop. `deps.handshakeTimeoutMs` (number > 0) overrides it.
const REACH_DIAL_HANDSHAKE_MS = 10_000;
// Low-connectivity: the attach
// handshake follows the GRANTED peer's measured RTO (5 RTO, ceiling 30 s); the constant above stays
// the floor. The machine id comes from the grant record itself (`peerInstanceId`), never from a
// registry read — a non-LAN dial never consults the row reader at all.
const ATTACH_HANDSHAKE_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });
const ATTACH_PATH = '/api/reach/attach';
// Why a loop stopped, for status(). The two terminal codes are the standard WS close codes.
const REASON_REVOKED = 'reach_revoked';
const REASON_EXPIRED = 'reach_expired';
const CLOSE_REVOKED = 4403;
const CLOSE_EXPIRED = 4410;

/** `http://host:port` -> `ws://host:port/api/reach/attach`; an already-ws url is kept. */
function attachUrlFor(base) {
  const raw = String(base || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  const wsBase = raw.replace(/^http/i, 'ws');
  return `${wsBase}${ATTACH_PATH}`;
}

/** The eighth-of-a-second jitter source, `Math.random` unless injected. */
function _defaultRandom() {
  return Math.random();
}

/** A parsed dial url, or null — the same WHATWG parse lib/peer-transport.js `_parse` runs. */
function _parseDialUrl(url) {
  try {
    return new URL(String(url === undefined || url === null ? '' : url));
  } catch {
    return null; // expected: an unparsable url is never a LAN dial — it gets the caller's own options
  }
}

/**
 * The row a dial url's ORIGIN belongs to, read from the registry the same way the
 * shared pinned fetch does — a `lib/peer-row-fetch.js` reader over `db-owner-client` cached
 * `listMachineRows()`, read lazily PER DIAL so a row registered mid-run is dialable without a restart.
 * A registry that cannot be read (or throws) pins nothing, so the refusal below is the answer.
 */
function _registryRowForUrl(url) {
  try {
    const rows = require('./peer-row-fetch').listMachineRows();
    return rowForOrigin(rows, url);
  } catch {
    return null; // expected: an unreadable registry pins nothing — the LAN dial then refuses
  }
}

/**
 * The pin decision for ONE attach url, resolved in the dial prologue so a refusal is
 * a dial verdict, never a connect-time throw.
 *
 * The url's private-LAN-ness decides whether a row is even looked up: only a LAN url consults the
 * registry (`rowForUrl`), because a pin is evidence about ONE address. Its options then come from
 * `peerWsOptions`, the tree's one pin rule — a `wss:` dial is pinned to the row's fingerprint (no pin
 * ⇒ throw `machine_tls_pin_missing`) and a plaintext `ws:` dial is refused (`machine_plaintext_refused`).
 * Every other url returns `{}`, so its dial options stay byte-for-byte what they were.
 *
 * @param {string} url the dial url
 * @param {{rowForUrl: Function, isLanHost: Function|null}} deps the resolved seams
 * @returns {object} options to spread into the WebSocket constructor (never for a refused dial — it throws)
 */
function _dialOptionsFor(url, { rowForUrl, isLanHost }) {
  const parsed = _parseDialUrl(url);
  if (!parsed) return {};
  const lan = isLanHost ? isLanHost(parsed.hostname) === true : isPrivateLanHost(parsed.hostname);
  let row = null;
  if (lan) {
    try {
      row = rowForUrl(url) || null;
    } catch {
      row = null; // expected: a throwing row reader pins nothing — the refusal below is the answer
    }
  }
  return peerWsOptions(url, row, { isLanHost });
}

/**
 * @param {{grants?: object, httpServer?: object, WebSocketImpl?: Function,
 *          createWebSocketStream?: Function, serveLink?: Function, now?: () => number,
 *          setTimeout?: Function, clearTimeout?: Function, random?: () => number,
 *          handshakeTimeoutMs?: number, logger?: {info?: Function, warn?: Function},
 *          onLinkClosed?: (linkInstanceId: string) => void,
 *          onLinkChange?: (reason: string) => void,
 *          maxBackoffMs?: number|(() => number),
 *          rowForUrl?: (url: string) => object|null, isLanHost?: Function|null}} [deps]
 */
function createReachDialer(deps = {}) {
  const grants = deps.grants || require('./reach-grants').getGrantStore();
  const httpServer = deps.httpServer || null;
  const WebSocketImpl = deps.WebSocketImpl || DefaultWebSocket;
  // The machine row that owns a dial url's origin, and the private-LAN predicate. Both
  // are seams a test injects fixtures through; production passes neither, so the row comes from the
  // registry (lib/peer-row-fetch.js) and the predicate is lib/peer-transport.js `isPrivateLanHost`.
  const rowForUrl = typeof deps.rowForUrl === 'function' ? deps.rowForUrl : _registryRowForUrl;
  const isLanHost = typeof deps.isLanHost === 'function' ? deps.isLanHost : null;
  const wrap = deps.createWebSocketStream || defaultCreateWebSocketStream;
  const serve = deps.serveLink || defaultServeLink;
  // The per-dial close seam, threaded into `serve({.})` below. `null` (production) means
  // `lib/reach-ingress.js` notifies its own process-level `onLinkClose` bus instead.
  const onLinkClosed = typeof deps.onLinkClosed === 'function' ? deps.onLinkClosed : null;
  // an OPTIONAL observer told about a
  // wake / network change the monitor caught (`_onLinkSuspect`). The pool uplink wires it to clear a
  // coordinator's transport-class proof failures and re-read its plan at once. `null` (a dialer built
  // without it) means the probe/redial behaviour is EXACTLY as before.
  const onLinkChange = typeof deps.onLinkChange === 'function' ? deps.onLinkChange : null;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setTimeoutFn = typeof deps.setTimeout === 'function' ? deps.setTimeout : setTimeout;
  const clearTimeoutFn = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : clearTimeout;
  const random = typeof deps.random === 'function' ? deps.random : _defaultRandom;
  // A positive caller value wins; otherwise the 10 s default, which stretches per
  // dial from the granted peer's own measured RTO (see the WebSocket construction in `_dial`).
  const handshakeTimeoutOverrideMs = typeof deps.handshakeTimeoutMs === 'number' && deps.handshakeTimeoutMs > 0
    ? deps.handshakeTimeoutMs
    : null;
  const logger = deps.logger || null;
  // the monitor's seams, so a unit test fires a wake and the 3 s probe deadline with no
  // sleeping at all.
  const setIntervalImpl = typeof deps.setIntervalImpl === 'function' ? deps.setIntervalImpl : setInterval;
  const clearIntervalImpl = typeof deps.clearIntervalImpl === 'function' ? deps.clearIntervalImpl : clearInterval;
  const networkInterfaces = typeof deps.interfaces === 'function' ? deps.interfaces : null;
  const wakeTickMs = deps.wakeTickMs === undefined ? WAKE_TICK_MS : deps.wakeTickMs;
  const wakeGapMs = deps.wakeGapMs === undefined ? WAKE_GAP_MS : deps.wakeGapMs;
  // The reconnect ceiling — a number, or a reader the caller resolves per backoff (the pool
  // uplink's "a candidate is proven" answer). A missing/invalid answer keeps the 60 s default.
  const maxBackoffMsDep = deps.maxBackoffMs;

  // grantId -> loop. The Map is the whole state: a loop exists while it is dialing or connected.
  const loops = new Map();
  // One monitor per dialer — it watches the MACHINE, not one link, so a wake probes
  // every live loop at once.
  let linkWatch = null;
  let stopped = false;

  function _now() {
    return Number(now()) || 0;
  }

  function _log(level, message, meta) {
    if (!logger || typeof logger[level] !== 'function') return;
    try {
      logger[level](message, meta);
    } catch { /* expected: a logging fault never breaks a link */ }
  }

  function _record(grantId) {
    return typeof grants.get === 'function' ? grants.get(grantId) : null;
  }

  /** does this grant still deserve a dial loop at all? */
  function _dialable(record) {
    if (!record) return false;
    if (!String(record.attachToken || '')) return false;
    if (record.revokedAt !== null && record.revokedAt !== undefined) return false;
    if (record.orphanedAt !== null && record.orphanedAt !== undefined) return false;
    if (record.expiresAt !== null && record.expiresAt !== undefined && _now() >= Number(record.expiresAt)) return false;
    return true;
  }

  function _urlsOf(record) {
    const list = Array.isArray(record && record.urls) ? record.urls : [];
    return list.map((u) => String(u || '')).filter(Boolean);
  }

  /**
   * The upgrade's header set. The bearer is this dialer's own, always; `record.attachHeaders`
   * is an OPTIONAL plain object of string values a record owner wants alongside it — the pool uplink
   * uses it to carry the peer identity its announce already sends (`x-ctm-sync-peer`, which is how the
   * coordinator resolves a pool attach: lib/reach-links.js `_verifyPoolAttach` →
   * lib/auth-context.js `resolveSyncPeerToken`). A grant link carries no `attachHeaders`, so its bytes
   * are exactly what they were; anything that is not a string value is ignored, and a record can never
   * replace the credential it attaches with.
   */
  function _attachHeaders(record) {
    const headers = {};
    const extra = record && record.attachHeaders;
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
      for (const [name, value] of Object.entries(extra)) {
        if (!name || typeof value !== 'string') continue;
        if (name.toLowerCase() === 'authorization') continue; // the bearer below is not negotiable
        headers[name] = value;
      }
    }
    headers.authorization = `Bearer ${record.attachToken}`;
    return headers;
  }

  function _clearTimer(loop, key) {
    if (!loop[key]) return;
    try {
      clearTimeoutFn(loop[key]);
    } catch { /* expected: an already-fired timer */ }
    loop[key] = null;
  }

  function _endLoop(grantId, state, lastError) {
    const loop = loops.get(String(grantId || ''));
    if (!loop) return;
    _clearTimer(loop, 'pingTimer');
    _clearTimer(loop, 'reconnectTimer');
    _clearTimer(loop, 'wakeTimer');
    _clearTimer(loop, 'connectTimer');
    loop.state = state;
    loop.lastError = lastError || null;
    loop.lastErrorCode = null;
    loops.delete(loop.grantId);
  }

  /** The socket's own close is the one teardown path; everything else routes through here. */
  function _closeSocket(loop, code, reason) {
    const ws = loop.ws;
    loop.ws = null;
    try {
      if (ws) ws.close(code, reason);
    } catch { /* expected: the socket may already be gone */ }
  }

  /**
   * Kill a socket whose PEER is gone (a ping timeout is the only caller): `terminate()`, never
   * `close()`, and `loop.ws` is LEFT SET so the socket's own `'close'` handler runs its one
   * teardown — clear the ping timer, close the h2 session, walk the URL roster and `_armReconnect`.
   *
   * Why this is its own path: `_closeSocket` nulls `loop.ws` BEFORE closing,
   * so on a ping timeout the `'close'` handler hit its `loop.ws !== ws` guard and returned — no
   * reconnect was armed and `status()` reported `state:'connected'` (with `lastError:'ping_timeout'`)
   * for ever, while `kick()` refused a new dial because the loop was still in `loops`. And `close()`
   * on a peer that just missed two pongs waits for a closing handshake that will never arrive.
   *
   * `close()`/revoke/expiry/shutdown keep `_closeSocket`: they set `loop.stopped` (or delete the loop)
   * first, so the nulled `loop.ws` making the handler a no-op is exactly what they rely on.
   */
  function _killSocket(loop, reason) {
    const ws = loop.ws;
    if (!ws) return;
    try {
      if (typeof ws.terminate === 'function') ws.terminate();
      else ws.close(1001, reason);
    } catch { /* expected: the socket may already be gone */ }
  }

  /**
   * stop this grant's loop for good and close its link IN THE SAME TICK. `code` is the WS
   * close code B reads (4403 ⇒ B forgets the link and its grant token; anything else ⇒ B re-dials
   * when H comes back).
   */
  function close(grantId, code = CLOSE_REVOKED, reason = REASON_REVOKED) {
    const key = String(grantId || '');
    const loop = loops.get(key);
    if (!loop) return false;
    _clearTimer(loop, 'pingTimer');
    _clearTimer(loop, 'reconnectTimer');
    _clearTimer(loop, 'wakeTimer');
    _clearTimer(loop, 'connectTimer');
    loop.stopped = true;
    // `serveLink(...).close` first (it tears the h2 session down in this tick), then the WebSocket
    // close frame — that order, and the one that gets the close code to B.
    try {
      if (loop.stream && typeof loop.stream.close === 'function') loop.stream.close(code, reason);
    } catch { /* expected: the session died with the socket */ }
    _closeSocket(loop, code, reason);
    loop.state = 'closed';
    loop.lastError = reason;
    loop.lastErrorCode = null;
    loops.delete(key);
    return true;
  }

  /**
   * The reconnect ceiling for THIS backoff — `deps.maxBackoffMs` when it answers a positive
   * number (a proven candidate caps it at PROVEN_BACKOFF_MAX_MS), else the 60 s default. A reader fault
   * is the default, never a throw.
   */
  function _backoffCeilingMs() {
    let cap = NaN;
    try {
      cap = typeof maxBackoffMsDep === 'function' ? Number(maxBackoffMsDep()) : Number(maxBackoffMsDep);
    } catch {
      cap = NaN; // expected: an unreadable cap keeps the default ceiling
    }
    return Number.isFinite(cap) && cap > 0 ? Math.min(cap, BACKOFF_MAX_MS) : BACKOFF_MAX_MS;
  }

  /** Full jitter between BACKOFF_MIN_MS and min(ceiling, min * 2^attempt). */
  function _backoffMs(attempt) {
    const exponent = Math.min(Number(attempt) || 0, MAX_BACKOFF_EXPONENT);
    const ceiling = Math.min(_backoffCeilingMs(), BACKOFF_MIN_MS * 2 ** exponent);
    const floor = Math.min(BACKOFF_MIN_MS, ceiling);
    const span = Math.max(0, ceiling - floor);
    return floor + Math.floor(random() * span);
  }

  /**
   * Has the caller reported a PROVEN candidate for this grant? `deps.maxBackoffMs` (the pool
   * uplink's own proven reader) answers `PROVEN_BACKOFF_MAX_MS` exactly while one is, so a ceiling
   * below the 60 s default IS that answer. An unreadable cap is "not proven" — the full handshake
   * budget then stands, never a shorter one on a guess.
   */
  function _provenCandidate() {
    return _backoffCeilingMs() < BACKOFF_MAX_MS;
  }

  function _armReconnect(loop) {
    if (stopped || loop.stopped) return;
    const record = _record(loop.grantId);
    if (!_dialable(record)) {
      // The grant was revoked/orphaned/expired while we were backing off — stop quietly.
      _endLoop(loop.grantId, 'orphaned', loop.lastError);
      return;
    }
    // a link the wake probe found dead redials AT ONCE, once, and the ladder starts over —
    // waiting out a rung earned before the machine slept is exactly the blindness the wake monitor removes.
    // The flag is consumed here, so the next ordinary drop is a ladder step again.
    const immediate = loop.immediateRedial === true;
    loop.immediateRedial = false;
    const delayMs = immediate ? 0 : _backoffMs(loop.attempt);
    if (!immediate) loop.attempt += 1;
    else loop.attempt = 0;
    loop.state = 'backoff';
    loop.since = _now();
    _log('info', '[reach] redial scheduled', { grantId: loop.grantId, delayMs, immediate });
    loop.reconnectTimer = setTimeoutFn(() => {
      loop.reconnectTimer = null;
      _dial(loop);
    }, delayMs);
  }

  // --- Wake / network-change detection ---------------------------

  /**
   * Probe every live loop the moment the machine wakes or changes network: one WebSocket PING on
   * each, with a 3 s deadline. A pong (the `ws.on('pong')` handler, which clears `wakeTimer`)
   * cancels it; a deadline that expires means the peer is unreachable even though the socket has
   * not noticed, so the socket is killed and its own `'close'` handler redials immediately.
   */
  function _onLinkSuspect(reason) {
    if (stopped) return;
    _log('info', '[reach] link suspect', { reason });
    for (const loop of loops.values()) {
      if (loop.stopped || loop.state !== 'connected' || !loop.ws) continue;
      try {
        loop.ws.ping();
      } catch {
        /* expected: the socket may be closing under us — the probe is best-effort */
        continue;
      }
      _clearTimer(loop, 'wakeTimer');
      loop.wakeTimer = setTimeoutFn(() => {
        loop.wakeTimer = null;
        if (stopped || loop.stopped || loop.state !== 'connected' || !loop.ws) return;
        loop.lastError = 'wake_no_pong';
        loop.lastErrorCode = null;
        loop.immediateRedial = true;
        _log('warn', '[reach] wake probe missed', { grantId: loop.grantId });
        _killSocket(loop, 'wake_no_pong');
      }, wakePongDeadlineMs(loop.url));
    }
    // tell the owner the network changed, AFTER the existing probe (and the immediate
    // redial its miss schedules) — the uplink clears a stale transport verdict and re-plans, so a
    // failed origin is re-proven within one tick rather than waiting out the verdict window. Optional
    // and GUARDED: a handler fault never breaks the probe or the redial above.
    if (onLinkChange) {
      try {
        onLinkChange(reason);
      } catch { /* expected: a link-change handler's fault never breaks the probe */ }
    }
  }

  function _armPing(loop) {
    if (stopped || loop.stopped) return;
    loop.pingTimer = setTimeoutFn(() => {
      loop.pingTimer = null;
      if (stopped || loop.stopped || loop.state !== 'connected') return;
      const record = _record(loop.grantId);
      if (record && record.expiresAt !== null && record.expiresAt !== undefined && _now() >= Number(record.expiresAt)) {
        // the grant expired — close the link; B forgets it (the 4403-class teardown).
        close(loop.grantId, CLOSE_EXPIRED, REASON_EXPIRED);
        return;
      }
      loop.pendingPings += 1;
      if (loop.pendingPings >= MAX_MISSED_PONGS) {
        loop.lastError = 'ping_timeout';
        loop.lastErrorCode = null;
        _log('warn', '[reach] ping timeout', { grantId: loop.grantId });
        _killSocket(loop, 'ping_timeout');
        return;
      }
      try {
        if (loop.ws) loop.ws.ping();
      } catch { /* expected: the socket may be closing */ }
      _armPing(loop);
    }, PING_INTERVAL_MS);
  }

  function _onUnexpectedResponse(loop, req, res) {
    const status = Number(res && res.statusCode) || 0;
    // 401 on attach means B has no such link (forgotten, or never created) — a dial loop
    // cannot fix that, so the grant is marked orphaned and the loop stops.
    loop.lastError = `attach_${status || 'response'}`;
    loop.lastErrorCode = null;
    if (status === 401) {
      try {
        if (typeof grants.markOrphaned === 'function') grants.markOrphaned(loop.grantId);
        if (typeof grants.flush === 'function') Promise.resolve(grants.flush()).catch(() => { /* expected: diagnostics only */ });
      } catch { /* expected: a store fault must not escape a socket handler */ }
      _endLoop(loop.grantId, 'orphaned', loop.lastError);
      return;
    }
    // Every OTHER non-101 answer is a refusal of THIS roster url, not of the link. The reach roster
    // (`lib/member-dial-candidates.js` `bearerDialCandidates`) offers a member's advertised LAN url
    // FIRST and its loopback LAST; a LAN listener refuses the reach upgrade with its own 403 (it
    // serves machine routes only), so a url that will not carry the attach must be WALKED exactly
    // like a dial that opened and closed — that is what `ws.on('close')` below already does, down to
    // the stream teardown. Ending the loop here (`_endLoop('backoff')`) stranded the grant: the
    // loopback url an attach is served on was never tried and nothing re-kicked, so the link
    // never came up — the attach-refused walk failure shows up in
    // tests-integration/phone-access-probes.test.js as a timeout, with the dialer reporting NO loop at all (`status` empty).
    _log('warn', '[reach] attach refused, walking to the next url', { grantId: loop.grantId, status, url: loop.url });
    try {
      if (loop.stream && typeof loop.stream.close === 'function') loop.stream.close(1006, 'attach_refused');
    } catch { /* expected: the session never came up over the refused upgrade */ }
    loop.stream = null;
    loop.urlIndex += 1;
    _armReconnect(loop);
  }

  function _dial(loop) {
    if (stopped || loop.stopped) return;
    const record = _record(loop.grantId);
    if (!_dialable(record)) {
      _endLoop(loop.grantId, 'orphaned', loop.lastError);
      return;
    }
    const urls = _urlsOf(record);
    if (!urls.length) {
      loop.lastError = 'no_url';
      loop.lastErrorCode = null;
      _armReconnect(loop);
      return;
    }
    const base = urls[loop.urlIndex % urls.length];
    const url = attachUrlFor(base);
    loop.url = url;
    loop.remote = '';
    loop.state = 'connecting';
    loop.since = _now();

    // The pin is resolved BEFORE any socket exists. A private-LAN `wss:` url is
    // dialled ONLY under the row that owns its origin (no pin ⇒ `machine_tls_pin_missing`) and a
    // plaintext `ws:` one is refused (`machine_plaintext_refused`) — so the attach credential never
    // leaves this host to an unproven peer. The refusal is a DIAL VERDICT: name it and walk to the
    // NEXT roster url, exactly as a dial that opened and closed does — a refused address must not
    // spend the whole roster. A non-LAN url resolves to `{}` and is untouched.
    let dialOptions = {};
    try {
      dialOptions = _dialOptionsFor(url, { rowForUrl, isLanHost });
    } catch (error) {
      loop.lastError = `dial_failed:${(error && error.code) || (error && error.message) || 'unknown'}`;
      loop.lastErrorCode = (error && error.code) || null;
      loop.urlIndex += 1;
      _armReconnect(loop);
      return;
    }

    // the attach WS is a mesh dial, pinned DIRECT while a proxy is active
    // so a peer dial is never hairpinned through it. But the pin LIVES in `createConnection`, and
    // MEASURED on this runtime (node v25, ws 8.x) node:http prefers an explicit `agent` own
    // connection over `options.createConnection` — spreading both would silently DISABLE the pin, and
    // because the pinned options carry `rejectUnauthorized:false` (a self-signed leaf is never
    // verified by `checkServerIdentity`), the dial would then accept ANY leaf unverified: strictly
    // worse than today's fail-closed. A pinned dial needs no agent at all — its connection
    // factory IS a raw `tls.connect`, so the env proxy can never reach it — so the agent rides only
    // the dials that carry no pin. `{}` with no active proxy either way.
    const agentOption = dialOptions.createConnection ? {} : wsDirectAgentOption(url);

    let ws = null;
    try {
      ws = new WebSocketImpl(url, {
        headers: _attachHeaders(record),
        perMessageDeflate: false,
        // Bound the opening handshake (was: unbounded). The granted peer's measured
        // RTO widens it (`record` above is this loop's own grant).
        handshakeTimeout: handshakeTimeoutOverrideMs
          || lqWiring.linkBudgetMs(record && record.peerInstanceId, REACH_DIAL_HANDSHAKE_MS, ATTACH_HANDSHAKE_BUDGET),
        ...dialOptions, // The LAN pin ({} for every non-LAN url, so its options are unchanged)
        ...agentOption,
      });
    } catch (error) {
      // A constructor that THROWS is the SAME dial verdict as an upgrade that was refused: this address
      // will not carry the attach, so WALK to the next roster url — exactly as the pin refusal above and
      // `ws.on('close')` below both already do. Without the walk the loop retries this one address for
      // ever on the 1 s..60 s ladder and a working url later in the roster is never tried. Observed as
      // tests-integration/phone-access-probes.test.js at its wall-clock bound: a peer's registry
      // row for the anchor had gained the anchor's advertised LAN url, and the hermetic
      // net-guard threw `CTM_EXTERNAL_NETWORK_DISABLED` out of `https.request` inside THIS constructor
      // (net-guard stack: lib/reach-dialer.js:508 <- :364) — while the loopback url that carries the
      // attach sat un-tried at index 1.
      loop.lastError = `dial_failed:${error && error.code ? error.code : (error && error.message) || 'unknown'}`;
      loop.lastErrorCode = (error && error.code) || null;
      loop.urlIndex += 1;
      _armReconnect(loop);
      return;
    }
    loop.ws = ws;
    loop.pendingPings = 0;
    // While a candidate is PROVEN, bound THIS candidate's time-to-open at CANDIDATE_CONNECT_MS.
    // A socket that has not fired `'open'` inside the budget is not carrying the attach — a dead LAN
    // gateway accepts the TCP connect but never completes the TLS handshake — so it is killed and the
    // loop WALKS to the next candidate at once (`immediateRedial`), instead of sitting out the whole
    // handshake budget before the relay is even tried.
    _clearTimer(loop, 'connectTimer');
    if (_provenCandidate()) {
      loop.connectTimer = setTimeoutFn(() => {
        loop.connectTimer = null;
        if (stopped || loop.stopped || loop.ws !== ws) return;
        loop.lastError = 'connect_budget';
        loop.lastErrorCode = null;
        loop.immediateRedial = true; // the NEXT candidate is dialled at once, not on the ladder
        _log('warn', '[reach] connect budget expired — walking to the next candidate', { grantId: loop.grantId, url: loop.url });
        _killSocket(loop, 'connect_budget');
      }, CANDIDATE_CONNECT_MS);
    }

    // Pitfall A: wrap and serve in the SAME TICK as construction — B writes the h2 preface the
    // moment it accepts the upgrade, so a wrapper created on 'open' would lose it.
    const duplex = wrap(ws);
    loop.stream = serve({
      duplex,
      httpServer,
      linkId: loop.linkId,
      grantId: loop.grantId,
      // Hand the close seam through
      // so a caller can observe THIS dial's death. Production passes nothing (`onLinkClosed` is null),
      // so `lib/reach-ingress.js` fires its own process-level bus — the box's decide-token store
      // subscribes there, exactly as it must for a connection it never sees a socket for.
      onClosed: onLinkClosed,
    });

    ws.on('open', () => {
      if (stopped || loop.stopped || loop.ws !== ws) return;
      _clearTimer(loop, 'connectTimer'); // The candidate opened — its budget no longer applies
      loop.state = 'connected';
      // The REAL peer of this socket (address:port), so a status reader can tell the physical path from the
      // logical url (a dial to one origin that a local proxy or tunnel carries elsewhere shows up here).
      try {
        const sock = ws._socket;
        loop.remote = sock && sock.remoteAddress ? `${sock.remoteAddress}:${sock.remotePort}` : '';
      } catch {
        loop.remote = ''; // expected: a socket that cannot say names no remote
      }
      loop.since = _now();
      loop.attempt = 0;
      loop.lastError = null;
      loop.lastErrorCode = null;
      _log('info', '[reach] link up', { grantId: loop.grantId, url });
      _armPing(loop);
    });
    ws.on('pong', () => {
      loop.pendingPings = 0;
      // a pong also answers the wake probe, so its deadline is cancelled here.
      _clearTimer(loop, 'wakeTimer');
    });
    ws.on('unexpected-response', (req, res) => {
      if (loop.ws !== ws) return;
      loop.ws = null;
      _onUnexpectedResponse(loop, req, res);
    });
    ws.on('error', (error) => {
      // A dial error is the ordinary "B is not there" case; the close handler schedules the retry.
      loop.lastError = `ws_error:${(error && error.code) || (error && error.message) || 'unknown'}`;
      loop.lastErrorCode = (error && error.code) || null;
    });
    ws.on('close', (code) => {
      if (loop.ws !== ws) return;
      loop.ws = null;
      _clearTimer(loop, 'pingTimer');
      _clearTimer(loop, 'wakeTimer');
      _clearTimer(loop, 'connectTimer'); // The socket is gone — its budget goes with it
      try {
        if (loop.stream && typeof loop.stream.close === 'function') loop.stream.close(code, 'ws_closed');
      } catch { /* expected: the session died with the socket */ }
      loop.stream = null;
      if (stopped || loop.stopped) return;
      // Next attempt walks to the next URL in the roster (LAN, then relay), then wraps.
      loop.urlIndex += 1;
      if (code === CLOSE_REVOKED) {
        // B refused this attach token for good (its link was forgotten). Stop; only a new grant helps.
        loop.lastError = 'attach_revoked';
        loop.lastErrorCode = null;
        _endLoop(loop.grantId, 'orphaned', loop.lastError);
        return;
      }
      _armReconnect(loop);
    });
  }

  /**
   * (Re)start one grant's dial loop. A loop already running for this grant is left alone (a second
   * dial would open a second link B would have to replace).
   */
  function kick(grantId) {
    const key = String(grantId || '');
    if (stopped || !key || loops.has(key)) return false;
    const record = _record(key);
    if (!_dialable(record)) return false;
    const loop = {
      grantId: key,
      linkId: key,
      urlIndex: 0,
      attempt: 0,
      pendingPings: 0,
      state: 'connecting',
      since: _now(),
      lastError: null,
      lastErrorCode: null,
      url: '',
      ws: null,
      stream: null,
      pingTimer: null,
      reconnectTimer: null,
      // The wake probe's 3 s deadline, and the once-only "redial now, not on the ladder"
      // flag the probe sets when it misses.
      wakeTimer: null,
      // The per-candidate connect budget (~CANDIDATE_CONNECT_MS while a candidate is proven).
      connectTimer: null,
      immediateRedial: false,
      stopped: false,
    };
    loops.set(key, loop);
    _dial(loop);
    return true;
  }

  /** one dial loop for every grant that already carries an attach token. */
  function start() {
    stopped = false;
    // one monitor for the process, started with the loops and stopped with them.
    if (!linkWatch) {
      linkWatch = createLinkWatch({
        onSuspect: _onLinkSuspect,
        now,
        setIntervalImpl,
        clearIntervalImpl,
        tickMs: wakeTickMs,
        gapMs: wakeGapMs,
        ...(networkInterfaces ? { interfaces: networkInterfaces } : {}),
      });
    }
    const rows = typeof grants.list === 'function' ? grants.list() : [];
    for (const row of rows) {
      const record = _record(row && row.grantId);
      if (_dialable(record)) kick(record.grantId);
    }
    return loops.size;
  }

  /** one row per loop. `url`/`since`/`lastError` describe the CURRENT attempt. */
  function status() {
    return [...loops.values()].map((loop) => ({
      grantId: loop.grantId,
      state: loop.state,
      url: loop.url,
      remote: loop.remote || '',
      since: loop.since,
      lastError: loop.lastError,
      // The errno `lastError` was built from, unparsed — a process-local EMFILE here
      // is one of the two causes that may restart this machine from day one.
      lastErrorCode: loop.lastErrorCode != null ? loop.lastErrorCode : null,
    }));
  }

  /** Stop every loop (a boot shutdown, or a test teardown). Closes each link with 1001/going_away. */
  function stop() {
    stopped = true;
    // the monitor and every probe deadline end with the loops they watched.
    if (linkWatch) linkWatch.stop();
    linkWatch = null;
    for (const loop of loops.values()) _clearTimer(loop, 'wakeTimer');
    for (const grantId of [...loops.keys()]) close(grantId, 1001, 'shutdown');
    loops.clear();
  }

  return { start, kick, close, status, stop, _loops: loops };
}

module.exports = {
  PING_INTERVAL_MS,
  MAX_MISSED_PONGS,
  WAKE_TICK_MS,
  WAKE_GAP_MS,
  WAKE_PONG_DEADLINE_MS,
  WAKE_PONG_BUDGET,
  wakePongDeadlineMs,
  BACKOFF_MIN_MS,
  BACKOFF_MAX_MS,
  PROVEN_BACKOFF_MAX_MS,
  CANDIDATE_CONNECT_MS,
  REACH_DIAL_HANDSHAKE_MS,
  ATTACH_PATH,
  REASON_REVOKED,
  REASON_EXPIRED,
  CLOSE_REVOKED,
  CLOSE_EXPIRED,
  attachUrlFor,
  createReachDialer,
};
