'use strict';

const REACHABILITY_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'MEMDA_MCP_PROXY_TIMEOUT',
]);

function isReachabilityError(error) {
  const code = String(error?.code || '').toUpperCase();
  if (REACHABILITY_CODES.has(code)) return true;
  const message = String(error?.message || error || '');
  return /socket hang up|connection (?:closed|reset)|timed out|timeout/i.test(message);
}

function _breakerError(code, message, retryAfterMs) {
  const error = new Error(message);
  error.code = code;
  error.retryAfterMs = Math.max(0, Math.ceil(Number(retryAfterMs) || 0));
  return error;
}

class McpDaemonBreaker {
  constructor(options = {}) {
    this.cooldownMs = Math.max(25, Number(options.cooldownMs) || 1000);
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.state = 'closed';
    this.openedAt = 0;
    this.probeInFlight = false;
    this.failures = 0;
    this.fastFailures = 0;
    this.recoveries = 0;
    this.lastFailureCode = '';
  }

  _admit() {
    if (this.state === 'closed') return 'normal';
    const elapsed = this.now() - this.openedAt;
    if (elapsed < this.cooldownMs) {
      this.fastFailures += 1;
      throw _breakerError(
        'MEMDA_MCP_DAEMON_BREAKER_OPEN',
        'Memda daemon is temporarily unavailable',
        this.cooldownMs - elapsed,
      );
    }
    if (this.probeInFlight) {
      this.fastFailures += 1;
      throw _breakerError(
        'MEMDA_MCP_DAEMON_PROBE_IN_FLIGHT',
        'Memda daemon recovery probe is already in progress',
        this.cooldownMs,
      );
    }
    this.state = 'half_open';
    this.probeInFlight = true;
    return 'probe';
  }

  // With a `probe` hook, the readiness check is its OWN request -- the caller's
  // operation is never the probe. On admission 'probe' the hook runs first: it resolves ->
  // the breaker closes (recoveries += 1) and the operation runs as a normal call; it rejects
  // -> the breaker re-opens and the caller gets a typed refusal without its call being sent.
  // Without a probe hook the old behaviour holds (the operation itself is the probe), so the
  // other callers are unchanged.
  async execute(operation, { probe } = {}) {
    const admitted = this._admit();
    let admission = admitted;
    let probeFailed = false;
    try {
      if (admitted === 'probe' && typeof probe === 'function') {
        try {
          await probe();
        } catch (error) {
          probeFailed = true;
          this.failures += 1;
          this.state = 'open';
          this.openedAt = this.now();
          this.lastFailureCode = String(error?.code || 'MEMDA_MCP_REACHABILITY_FAILURE').slice(0, 80);
          throw _breakerError(
            'MEMDA_MCP_DAEMON_RECOVERING',
            'Memda daemon is restarting; the call was not sent',
            this.cooldownMs,
          );
        }
        this.state = 'closed';
        this.openedAt = 0;
        this.lastFailureCode = '';
        this.recoveries += 1;
        admission = 'normal';
      }
      const result = await operation({ admission, state: this.state });
      if (admission === 'probe') this.recoveries += 1;
      this.state = 'closed';
      this.openedAt = 0;
      this.lastFailureCode = '';
      return result;
    } catch (error) {
      if (isReachabilityError(error)) {
        this.failures += 1;
        this.state = 'open';
        this.openedAt = this.now();
        this.lastFailureCode = String(error?.code || 'MEMDA_MCP_REACHABILITY_FAILURE').slice(0, 80);
      } else if (admission === 'probe' && !probeFailed) {
        this.state = 'closed';
        this.openedAt = 0;
        this.lastFailureCode = '';
      }
      throw error;
    } finally {
      if (admitted === 'probe') this.probeInFlight = false;
    }
  }

  snapshot() {
    const now = this.now();
    return {
      state: this.state,
      cooldown_ms: this.cooldownMs,
      retry_after_ms: this.state === 'open' ? Math.max(0, this.cooldownMs - (now - this.openedAt)) : 0,
      probe_in_flight: this.probeInFlight,
      failures: this.failures,
      fast_failures: this.fastFailures,
      recoveries: this.recoveries,
      last_failure_code: this.lastFailureCode,
    };
  }
}

module.exports = { McpDaemonBreaker, isReachabilityError };
