'use strict';

const EventEmitter = require('events');

const WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const DEGRADED_THRESHOLD = 3;
const DOWN_THRESHOLD = 5;
const BASE_PROBE_INTERVAL_MS = 60 * 1000; // 60s, matches provider-health-state.js's re-open doubling shape
const MAX_PROBE_INTERVAL_MS = 60 * 60 * 1000; // 60 minutes cap

// The error codes that mean
// "the TCP connect never completed". A dead gateway (VPN down) surfaces as
// undici's UND_ERR_CONNECT_TIMEOUT — usually wrapped by an SDK into
// `TypeError: fetch failed` with the real code on `cause.code` — or, from the
// node:http/https provider shim (llm/ca-trust-fetch.js), on `code` directly.
// DNS/routing variants ride `cause.code` too. All of them are NETWORK failures
// (nothing was reached), NOT caller timeouts: blaming a "timeout" would send the
// user to switch provider/model when the route was simply unreachable.
const CONNECT_TIMEOUT_CODE = 'UND_ERR_CONNECT_TIMEOUT';
const CONNECT_CAUSE_CODES = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);

function errorCodeOf(value) {
  const code = value?.code;
  return typeof code === 'string' ? code.toUpperCase() : '';
}

/** True when `error` is a connect-phase failure — `code` is
 *  UND_ERR_CONNECT_TIMEOUT, or `cause.code` is one of the connect/routing
 *  codes. Exported so the completion path can count exactly this class of
 *  failure (see llm/model-roles.js) without re-deriving the vocabulary. */
function isConnectPhaseError(error) {
  if (!error || typeof error !== 'object') return false;
  if (errorCodeOf(error) === CONNECT_TIMEOUT_CODE) return true;
  const causeCode = errorCodeOf(error.cause);
  if (causeCode === CONNECT_TIMEOUT_CODE) return true;
  return CONNECT_CAUSE_CODES.has(causeCode);
}

/**
 * Classify an error into a category with retriability info.
 */
function classifyError(error) {
  const msg = error?.message || '';
  const status = error?.status || error?.statusCode;
  if (status === 401 || status === 403) return { type: 'auth', retriable: false };
  if (status === 429) return { type: 'rate_limit', retriable: true };
  if (status >= 500) return { type: 'server_error', retriable: true };
  // Checked before the prose rules: "Connect Timeout Error" also contains
  // "timeout", and a connect failure is a network failure, not a slow response.
  if (isConnectPhaseError(error)) return { type: 'network', retriable: true };
  if (msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND') || msg.includes('fetch failed')) return { type: 'network', retriable: true };
  if (msg.includes('timeout') || msg.includes('ETIMEDOUT')) return { type: 'timeout', retriable: true };
  return { type: 'unknown', retriable: true };
}

function createProviderState() {
  return {
    status: 'healthy',         // 'healthy' | 'degraded' | 'down'
    consecutiveFailures: 0,
    lastSuccess: null,
    lastError: null,
    totalCalls: 0,
    recentCalls: [],           // [{ time, success }]
    downSince: null,           // ms epoch — when the latch tripped
    probeIntervalMs: BASE_PROBE_INTERVAL_MS, // doubles per re-open, capped at MAX_PROBE_INTERVAL_MS
    nextProbeAt: null,         // ms epoch; null when not down — the lazy recovery gate
  };
}

class ProviderHealth extends EventEmitter {
  constructor() {
    super();
    /** @type {Map<string, object>} */
    this._providers = new Map();
    this._allDown = false;
    // Most recent default-routing notice (set when the live default falls back to
    // another provider/CLI, cleared when the default recovers). Surfaced to the user
    // via getSystemHealth() → /api/models/health.
    this._routingNotice = null;
  }

  /** Record (or clear) the latest default-provider routing notice for the UI. */
  recordRoutingNotice(notice) {
    this._routingNotice = notice ? { ...notice, at: new Date().toISOString() } : null;
    return this._routingNotice;
  }

  getRoutingNotice() {
    return this._routingNotice;
  }

  clearRoutingNotice() {
    this._routingNotice = null;
  }

  _getOrCreate(providerId) {
    if (!this._providers.has(providerId)) {
      this._providers.set(providerId, createProviderState());
    }
    return this._providers.get(providerId);
  }

  _pruneOldCalls(state) {
    const cutoff = Date.now() - WINDOW_MS;
    state.recentCalls = state.recentCalls.filter(c => c.time >= cutoff);
  }

  _getRecentCalls(state) {
    const cutoff = Date.now() - WINDOW_MS;
    return state.recentCalls.filter(c => c.time >= cutoff);
  }

  _calcFailureRate(state) {
    const recent = this._getRecentCalls(state);
    if (recent.length === 0) return 0;
    const failures = recent.filter(c => !c.success).length;
    return failures / recent.length;
  }

  /**
   * Track a call result for a provider.
   */
  trackCall(providerId, success, error) {
    const state = this._getOrCreate(providerId);
    const now = Date.now();

    state.totalCalls++;
    state.recentCalls.push({ time: now, success });

    // Prune old entries periodically (keep sliding window manageable)
    if (state.recentCalls.length > 200) {
      this._pruneOldCalls(state);
    }

    const previousStatus = state.status;

    if (success) {
      state.lastSuccess = new Date(now);
      state.consecutiveFailures = 0;
      // Clear the recovery latch on every success — a healthy/degraded provider
      // has nothing to clear (already null), and a down provider that just
      // succeeded (necessarily via a probe that got past isProbeDue()) is fully
      // reopened: reset the backoff to the base interval, not just to healthy.
      state.downSince = null;
      state.probeIntervalMs = BASE_PROBE_INTERVAL_MS;
      state.nextProbeAt = null;

      if (previousStatus === 'degraded' || previousStatus === 'down') {
        state.status = 'healthy';
        this.emit('provider-recovered', { providerId });

        // Check if we were in all-down state and are now recovering
        if (this._allDown) {
          this._allDown = false;
          this.emit('provider-back-online', { providerId });
        }
      }
    } else {
      state.consecutiveFailures++;
      state.lastError = {
        time: new Date(now),
        message: error?.message || 'Unknown error',
        code: error?.status || error?.statusCode || error?.code || null,
      };

      if (state.consecutiveFailures >= DOWN_THRESHOLD && previousStatus !== 'down') {
        // First transition into 'down' — stamp the clock and arm the first probe.
        state.status = 'down';
        state.downSince = now;
        state.probeIntervalMs = BASE_PROBE_INTERVAL_MS;
        state.nextProbeAt = now + state.probeIntervalMs;
        this.emit('provider-down', {
          providerId,
          consecutiveFailures: state.consecutiveFailures,
          lastError: state.lastError,
        });
        this._checkAllDown();
      } else if (previousStatus === 'down') {
        // Re-open: a probe attempt (or any call while down) failed again —
        // double the backoff, capped, and re-arm the next probe time. Mirrors
        // provider-health-state.js's probe_interval_ms doubling semantics.
        state.probeIntervalMs = Math.min(state.probeIntervalMs * 2, MAX_PROBE_INTERVAL_MS);
        if (!state.downSince) state.downSince = now;
        state.nextProbeAt = now + state.probeIntervalMs;
      } else if (state.consecutiveFailures >= DEGRADED_THRESHOLD && previousStatus === 'healthy') {
        state.status = 'degraded';
        this.emit('provider-degraded', {
          providerId,
          consecutiveFailures: state.consecutiveFailures,
          lastError: state.lastError,
        });
      }
    }
  }

  /**
   * True when a 'down' provider's backoff has aged past nextProbeAt — the
   * caller SHOULD attempt a real call (isDown() falls through to the circuit
   * check instead of blocking). Always false for a provider that is not down,
   * including providers never seen. Injectable `now` so tests need no fake
   * timers.
   */
  isProbeDue(providerId, now = Date.now()) {
    const state = this._providers.get(providerId);
    if (!state || state.status !== 'down') return false;
    if (!Number.isFinite(state.nextProbeAt)) return true;
    return now >= state.nextProbeAt;
  }

  _checkAllDown() {
    const allDown = [...this._providers.values()].every(s => s.status === 'down');
    if (allDown) {
      this._allDown = true;
      const providers = {};
      for (const [id, s] of this._providers) {
        providers[id] = { status: s.status, consecutiveFailures: s.consecutiveFailures };
      }
      this.emit('all-providers-down', { providers });
    }
  }

  /**
   * Get health status for a specific provider.
   */
  getProviderHealth(providerId) {
    const state = this._getOrCreate(providerId);
    return {
      status: state.status,
      consecutiveFailures: state.consecutiveFailures,
      lastSuccess: state.lastSuccess,
      lastError: state.lastError,
      totalCalls: state.totalCalls,
      failureRate: this._calcFailureRate(state),
      // The recovery clock must be observable, not just internally consulted.
      // Omitting these made the 'DOWN' log line print "next probe due
      // unknown" every time, and left any caller unable to tell a latch that
      // will reopen in a minute from one that will not reopen for an hour.
      downSince: state.downSince,
      probeIntervalMs: state.probeIntervalMs,
      nextProbeAt: state.nextProbeAt,
    };
  }

  /**
   * Get health status for all tracked providers.
   */
  getSystemHealth() {
    const providers = {};
    const healthyProviders = [];

    for (const [id] of this._providers) {
      const h = this.getProviderHealth(id);
      providers[id] = h;
      if (h.status === 'healthy') {
        healthyProviders.push(id);
      }
    }

    return {
      providers,
      hasHealthyProvider: healthyProviders.length > 0,
      healthyProviders,
      routingNotice: this._routingNotice,
    };
  }

  /**
   * Check if a provider is healthy enough to use.
   * Unknown (never-seen) providers are assumed healthy.
   */
  isHealthy(providerId) {
    if (!this._providers.has(providerId)) return true;
    const state = this._providers.get(providerId);
    return state.status !== 'down';
  }

  /**
   * Get ordered list of healthy provider IDs (best first).
   * Sorted by: healthy before degraded, then by lowest failure rate.
   */
  getHealthyProviders() {
    const result = [];
    for (const [id] of this._providers) {
      const state = this._providers.get(id);
      if (state.status !== 'down') {
        result.push({
          id,
          status: state.status,
          failureRate: this._calcFailureRate(state),
        });
      }
    }

    result.sort((a, b) => {
      // healthy before degraded
      if (a.status !== b.status) {
        return a.status === 'healthy' ? -1 : 1;
      }
      // lower failure rate first
      return a.failureRate - b.failureRate;
    });

    return result.map(r => r.id);
  }
}

// Singleton for app-wide use
const defaultInstance = new ProviderHealth();

// Until now these events had ZERO subscribers anywhere in memda — they
// were emitted into the void. That is why a provider incident left no trace at
// all: an operator had no way to see that a
// provider had been latched out, let alone when. Attached to the singleton
// (not to the class) so constructing a ProviderHealth in a test stays silent.
// Matches the timestamped one-line format used by provider-availability.js.
function healthLog(msg) {
  console.log(`[${new Date().toISOString()}] [provider-health] ${msg}`);
}
defaultInstance.on('provider-down', ({ providerId, consecutiveFailures, lastError }) => {
  const state = defaultInstance.getProviderHealth(providerId);
  const next = state?.nextProbeAt ? new Date(state.nextProbeAt).toISOString() : 'unknown';
  healthLog(`DOWN ${providerId} after ${consecutiveFailures} consecutive failures`
    + ` (last: ${lastError?.message || 'unknown'}) — next probe due ${next}`);
});
defaultInstance.on('provider-degraded', ({ providerId, consecutiveFailures }) => {
  healthLog(`DEGRADED ${providerId} after ${consecutiveFailures} consecutive failures`);
});
defaultInstance.on('provider-recovered', ({ providerId }) => {
  healthLog(`RECOVERED ${providerId} — latch cleared, backoff reset`);
});
defaultInstance.on('provider-back-online', ({ providerId }) => {
  healthLog(`BACK ONLINE ${providerId} — at least one provider is healthy again`);
});

module.exports = { ProviderHealth, classifyError, isConnectPhaseError, default: defaultInstance };
