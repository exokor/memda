'use strict';
/*
 * reconnect-policy.js — pure, node-testable reconnect/backoff policy for the phone app.
 *
 * Dev Tunnels answers every request with HTTP 429 while the tunnel is quota-blocked,
 * so the phone needs two pure derivations with no DOM/state reads:
 *   - wsReconnectDelayMs: full-jitter capped exponential backoff for the WS reconnect timer.
 *   - edgeBlockFromHeaders: how long the dev-tunnels edge will keep refusing this origin,
 *     derived from the 429 headers it sends (Retry-After / x-ms-ratelimit-*).
 *
 * Mirrors mobile-review-core.js's UMD shape: node require() gets the pure core for
 * tests, the browser gets window.CtmReconnectPolicy. app.js and sw.js both consume it;
 * sw.js inlines its own copy of the header precedence (service workers cannot use
 * window helpers), and the two must stay in sync.
 */
(function initCtmReconnectPolicy(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CtmReconnectPolicy = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function build() {
  const DEFAULT_RETRY_AFTER_MS = 60_000;
  const MIN_DELAY_MS = 250;

  function connectionPresentation({ kind, text, authenticated, edgeBlocked }) {
    const connectionKind = edgeBlocked ? 'offline' : kind;
    const authLabel = !authenticated && (text === 'Sign in' || text === 'Locked');
    const label = edgeBlocked && !authLabel ? 'Tunnel blocked' : text || (kind === 'live' ? 'Live'
      : kind === 'offline' ? 'Offline' : 'Stale');
    const needsAuth = !authenticated && (connectionKind === 'offline' || label === 'Sign in' || label === 'Locked');
    return { kind: connectionKind, label, needsAuth };
  }

  // Full jitter (AWS "Exponential Backoff and Jitter"): uniform in [MIN_DELAY_MS,
  // min(cap, base * 2^attempt)]. random is injectable so tests can pin the draws.
  function wsReconnectDelayMs(attempt, baseMs = 1000, capMs = 60_000, random = Math.random) {
    const base = Math.max(0, Number(baseMs) || 0);
    const cap = Math.max(0, Number(capMs) || 0);
    const exponent = Math.max(0, Math.floor(Number(attempt) || 0));
    const growth = Math.min(cap, base * 2 ** exponent);
    const draw = typeof random === 'function' ? random() : Math.random();
    return Math.max(MIN_DELAY_MS, Math.round(draw * growth));
  }

  function headerSecondsMs(get, name, nowMs) {
    const raw = String((typeof get === 'function' ? get(name) : '') || '').trim();
    if (!raw) return 0;
    if (/^\d+(\.\d+)?$/.test(raw)) return Math.max(0, Math.ceil(Number(raw) * 1000));
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
    return 0;
  }

  function headerEpochMs(get, name) {
    const raw = String((typeof get === 'function' ? get(name) : '') || '').trim();
    if (!/^\d+(\.\d+)?$/.test(raw)) return 0;
    const epochSeconds = Number(raw);
    if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return 0;
    return Math.max(0, Math.round(epochSeconds * 1000));
  }

  function edgeBlockKind(get) {
    return String((typeof get === 'function' ? get('x-ms-ratelimit-limit') : '') || '').trim() === '0'
      ? 'account_quota'
      : 'unknown';
  }

  // Precedence: Retry-After (seconds or HTTP-date) -> x-ms-ratelimit-retry-after (seconds)
  // -> x-ms-ratelimit-reset (epoch seconds) -> 60 s. kind reads the edge's own verdict:
  // x-ms-ratelimit-limit: 0 means the tunnel's bandwidth quota is gone, not one hot client.
  function edgeBlockFromHeaders(get, nowMs = Date.now()) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    let retryAfterMs = headerSecondsMs(get, 'Retry-After', now);
    if (retryAfterMs > 0) {
      return { retry_after_ms: retryAfterMs, blocked_until_ms: now + retryAfterMs, kind: edgeBlockKind(get) };
    }
    retryAfterMs = headerSecondsMs(get, 'x-ms-ratelimit-retry-after', now);
    if (retryAfterMs > 0) {
      return { retry_after_ms: retryAfterMs, blocked_until_ms: now + retryAfterMs, kind: edgeBlockKind(get) };
    }
    const resetMs = headerEpochMs(get, 'x-ms-ratelimit-reset');
    // A reset stamp already in the past carries no forward-looking window — fall
    // through to the 60 s default rather than reporting "unblocked now" and letting
    // every caller hammer a still-blocked edge.
    if (resetMs > now) {
      return { retry_after_ms: resetMs - now, blocked_until_ms: resetMs, kind: edgeBlockKind(get) };
    }
    return { retry_after_ms: DEFAULT_RETRY_AFTER_MS, blocked_until_ms: now + DEFAULT_RETRY_AFTER_MS, kind: edgeBlockKind(get) };
  }

  // ---------------------------------------------------------------------------------------------
  // The phone's
  // liveness estimator. Pure — no timers, no DOM; app.js owns every timer and calls these.
  //
  // Why: the phone used to tear its socket down when one pong came back later than a fixed 2.5 s
  // (app.js WS_FOREGROUND_PONG_TIMEOUT_MS), even though a pong is produced on CTM's main thread
  // and travels phone → the relay round trip → back. Only 45 s with no inbound frame at all
  // is dead. A late pong is *slow*. The
  // deadline itself follows the measured RTT (RFC 6298 RTO: SRTT + max(100 ms, 4·RTTVAR), α=1/8,
  // β=1/4), clamped to [minDeadlineMs, maxDeadlineMs].
  // ---------------------------------------------------------------------------------------------
  const WS_HEARTBEAT_MS = 25_000;
  const WS_MIN_PONG_DEADLINE_MS = 2500;
  const WS_MAX_PONG_DEADLINE_MS = 10_000;
  const WS_DEAD_AFTER_MS = 45_000;
  const RTTVAR_ALPHA = 1 / 4;
  const SRTT_ALPHA = 1 / 8;
  const RTO_MIN_VARIANCE_MS = 100;

  function positiveMs(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : fallback;
  }

  function timestampMs(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
  }

  function clampMs(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  // { heartbeatMs, minDeadlineMs, maxDeadlineMs, deadAfterMs } -> the estimator. `observeInbound`
  // is called for EVERY inbound frame (any inbound byte proves the socket alive);
  // `observePong` is called with the measured RTT; `verdict` is asked by the app's own timers,
  // and `pingSentAt` is the outstanding ping's send time (the app already tracks it — the
  // estimator stays stateless about pings so it can never disagree with the app's pong timer).
  function createWsLiveness(options = {}) {
    const heartbeatMs = positiveMs(options.heartbeatMs, WS_HEARTBEAT_MS);
    const minDeadlineMs = positiveMs(options.minDeadlineMs, WS_MIN_PONG_DEADLINE_MS);
    const maxDeadlineMs = Math.max(minDeadlineMs, positiveMs(options.maxDeadlineMs, WS_MAX_PONG_DEADLINE_MS));
    const deadAfterMs = positiveMs(options.deadAfterMs, WS_DEAD_AFTER_MS);
    let srttMs = 0;
    let rttvarMs = 0;
    let samples = 0;
    let lastInboundAt = 0;

    function observeInbound(nowMs) {
      lastInboundAt = timestampMs(nowMs, lastInboundAt);
      return lastInboundAt;
    }

    // RFC 6298 2.2/2.3: the FIRST sample seeds SRTT = R, RTTVAR = R/2 (no history arm); every
    // later sample uses the OLD SRTT for the deviation term, exactly as the RFC orders it.
    function observePong(rttMs) {
      const sample = positiveMs(rttMs, 0);
      if (samples === 0) {
        srttMs = sample;
        rttvarMs = sample / 2;
        samples = 1;
        return snapshot();
      }
      rttvarMs = (1 - RTTVAR_ALPHA) * rttvarMs + RTTVAR_ALPHA * Math.abs(srttMs - sample);
      srttMs = (1 - SRTT_ALPHA) * srttMs + SRTT_ALPHA * sample;
      samples += 1;
      return snapshot();
    }

    function pongDeadlineMs() {
      if (samples === 0) return minDeadlineMs;
      const rto = srttMs + Math.max(RTO_MIN_VARIANCE_MS, 4 * rttvarMs);
      return clampMs(Math.round(rto), minDeadlineMs, maxDeadlineMs);
    }

    // probe=false (an ordinary heartbeat): dead iff no inbound frame for deadAfterMs; slow iff the
    // outstanding ping is past its deadline. probe=true (the foreground-resume probe — the iOS
    // zombie case): dead iff nothing arrived since the probe was sent and its deadline elapsed.
    function verdict(nowMs, opts = {}) {
      const at = timestampMs(nowMs, 0) || Date.now();
      const pingSentAt = timestampMs(opts.pingSentAt, 0);
      if (opts.probe === true) {
        if (!pingSentAt) return 'alive';
        if (lastInboundAt >= pingSentAt) return 'alive';
        return at - pingSentAt >= pongDeadlineMs() ? 'dead' : 'alive';
      }
      if (lastInboundAt && at - lastInboundAt >= deadAfterMs) return 'dead';
      if (pingSentAt && lastInboundAt < pingSentAt && at - pingSentAt >= pongDeadlineMs()) return 'slow';
      return 'alive';
    }

    function snapshot() {
      return { srttMs: Math.round(srttMs), rttvarMs: Math.round(rttvarMs), lastInboundAt };
    }

    return {
      observeInbound, observePong, pongDeadlineMs, verdict, snapshot,
      heartbeatMs, minDeadlineMs, maxDeadlineMs, deadAfterMs,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Close code 1012 is a PLANNED restart, not a failure. CTM closes with 1012 only on
  // its own restart (lib/graceful-shutdown.js), and Fly documents 1012 as "reconnect". The phone
  // shows `Updating` and retries after a fixed 1000 ms WITHOUT climbing the backoff ladder, so a
  // restart that takes seconds does not push the phone up its own ladder.
  // ---------------------------------------------------------------------------------------------
  const WS_RESTART_CLOSE_CODE = 1012;
  const WS_RESTART_RETRY_MS = 1000;

  function wsCloseDecision(code) {
    const value = Number(code);
    if (Number.isFinite(value) && Math.trunc(value) === WS_RESTART_CLOSE_CODE) {
      return { label: 'Updating', delayMs: WS_RESTART_RETRY_MS, climb: false, trigger: 'restart_1012' };
    }
    return { label: '', delayMs: 1200, climb: true, trigger: 'socket_closed' };
  }

  // ---------------------------------------------------------------------------------------------
  // The phone side of the socket ledger. Every close the app initiates or observes
  // appends ONE entry to a 64-entry ring; after the next `hello` the unsent entries are sent once
  // as `{type:'client-socket-report', entries:[…]}` (app.js does the send). The shape is
  //   { at, code, reason, trigger, openMs, lastInboundAgoMs, srttMs, transport }
  // `trigger` is a closed set (unknown -> 'other'); `transport` is the phone's ADVISORY guess —
  // CTM derives the authoritative value from the socket's ingress provenance.
  // ---------------------------------------------------------------------------------------------
  const SOCKET_LEDGER_CAPACITY = 64;
  const SOCKET_REPORT_TYPE = 'client-socket-report';
  const SOCKET_LEDGER_TRIGGERS = new Set([
    'pong_dead', 'socket_closed', 'socket_error', 'hidden', 'restart_1012',
    'auth', 'instance', 'lease', 'replaced', 'offline', 'other',
  ]);
  const SOCKET_LEDGER_TRANSPORTS = new Set(['relay', 'tunnel', 'lan', 'unknown']);
  const REASON_MAX_LENGTH = 200;
  const MAX_CLOSE_CODE = 4999;

  function normalizeTrigger(value) {
    const trigger = String(value == null ? '' : value);
    return SOCKET_LEDGER_TRIGGERS.has(trigger) ? trigger : 'other';
  }

  function normalizeTransport(value) {
    const transport = String(value == null ? '' : value);
    return SOCKET_LEDGER_TRANSPORTS.has(transport) ? transport : 'unknown';
  }

  function normalizeCloseCode(value) {
    const code = Math.trunc(Number(value));
    if (!Number.isFinite(code) || code < 0) return 0;
    return Math.min(MAX_CLOSE_CODE, code);
  }

  function normalizeEntry(trigger, facts, at) {
    const liveness = facts.liveness && typeof facts.liveness === 'object' ? facts.liveness : {};
    const openedAt = timestampMs(facts.openedAt, 0);
    const lastInboundAt = timestampMs(liveness.lastInboundAt, 0);
    return {
      at,
      code: normalizeCloseCode(facts.code),
      reason: String(facts.reason == null ? '' : facts.reason).slice(0, REASON_MAX_LENGTH),
      trigger: normalizeTrigger(trigger),
      openMs: openedAt ? Math.max(0, at - openedAt) : 0,
      lastInboundAgoMs: lastInboundAt ? Math.max(0, at - lastInboundAt) : 0,
      srttMs: Math.max(0, Math.round(positiveMs(liveness.srttMs, 0))),
      transport: normalizeTransport(facts.transport),
    };
  }

  // { capacity, now } -> { record, pending, takePending, snapshot, size, suppressed, capacity, reportType }.
  // `record(trigger, { code, reason, now, openedAt, liveness: {srttMs,lastInboundAt}, transport, socket })`
  // reads the app's live state, so no call site has to assemble the wire shape itself.
  //
  // ONE entry per socket, FIRST cause wins (`facts.socket` is the identity key). Without that, a
  // phone-initiated close is counted twice: `failWsLiveness` records `pong_dead` and then its own
  // `close` event reaches app.js's close listener, `socket_error` is followed by the browser's
  // `close`, and the hidden close is followed by a 4100 `close` — every deliberate teardown
  // would land in `socket_closed` as well, which is exactly the number this module exists to measure.
  // Identity (a WeakSet on the socket object) rather than a flag written onto the socket: a
  // caller that discovers a NEW socket is never mistaken for one already counted, the set holds no
  // strong reference, and a caller that passes no socket (the `replaced`/`lease` paths null
  // `state.ws` before recording, and their socket's listener bails on its own guard) still records.
  function createSocketLedger(options = {}) {
    const capacity = Math.max(1, Math.floor(positiveMs(options.capacity, SOCKET_LEDGER_CAPACITY)) || SOCKET_LEDGER_CAPACITY);
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const entries = [];
    const ended = new WeakSet();
    let sentCount = 0;
    let suppressedCount = 0;

    function record(trigger, facts = {}) {
      const socket = facts.socket;
      if (socket && (typeof socket === 'object' || typeof socket === 'function')) {
        if (ended.has(socket)) {
          suppressedCount += 1;
          return null;
        }
        ended.add(socket);
      }
      const at = timestampMs(facts.now, 0) || timestampMs(now(), 0) || 0;
      const entry = normalizeEntry(trigger, facts, at);
      entries.push(entry);
      while (entries.length > capacity) {
        entries.shift();
        sentCount = Math.max(0, sentCount - 1);
      }
      return entry;
    }

    function pending() {
      return entries.slice(sentCount);
    }

    function takePending() {
      const unsent = entries.slice(sentCount);
      sentCount = entries.length;
      return unsent;
    }

    function snapshot() {
      return entries.map((entry) => ({ ...entry }));
    }

    function suppressed() {
      return suppressedCount;
    }

    return { record, pending, takePending, snapshot, suppressed, size: () => entries.length, capacity, reportType: SOCKET_REPORT_TYPE };
  }

  // ---------------------------------------------------------------------------------------------
  // The reconnect reconcile mode. A WebSocket `hello` on a foreground page still reconciles the
  // list, but 'full' ONLY when the phone measured a disconnection at least longGapMs long; every
  // other reconnect asks for a delta (`since=`) and lets the server decide — it already answers an
  // unknown/evicted revision with a full snapshot (lib/standup-incremental.js), so the client never
  // has to guess. An unknown downSince (no earlier socket in THIS page life) is a cold boot,
  // not a gap: the 12 h cold-boot cache rule already owns that case (public/m/private-cache.js),
  // so it is a delta here. Pure — no DOM, no clock reads: the caller supplies `now`.
  // ---------------------------------------------------------------------------------------------
  function reconnectReconcileMode({ downSince, now, longGapMs } = {}) {
    const gapIsKnown = Number.isFinite(downSince) && downSince > 0 && longGapMs > 0;
    return gapIsKnown && now - downSince >= longGapMs ? 'full' : 'delta';
  }

  return {
    connectionPresentation,
    wsReconnectDelayMs,
    edgeBlockFromHeaders,
    createWsLiveness,
    wsCloseDecision,
    createSocketLedger,
    reconnectReconcileMode,
    WS_HEARTBEAT_MS,
    WS_MIN_PONG_DEADLINE_MS,
    WS_MAX_PONG_DEADLINE_MS,
    WS_DEAD_AFTER_MS,
    WS_RESTART_CLOSE_CODE,
    WS_RESTART_RETRY_MS,
    SOCKET_LEDGER_CAPACITY,
    SOCKET_REPORT_TYPE,
    SOCKET_LEDGER_TRIGGERS,
    SOCKET_LEDGER_TRANSPORTS,
  };
});
