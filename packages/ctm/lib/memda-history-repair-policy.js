'use strict';

class HistoryRepairPolicy {
  constructor({
    standingIntervalMs = 60_000,
    busyIntervalMs = 250,
    retryIntervalMs = 5_000,
    maxRetryMs = 300_000,
    random = Math.random,
  } = {}) {
    this.standingIntervalMs = Math.max(1_000, Number(standingIntervalMs) || 60_000);
    this.busyIntervalMs = Math.max(25, Number(busyIntervalMs) || 250);
    this.retryIntervalMs = Math.max(250, Number(retryIntervalMs) || 5_000);
    this.maxRetryMs = Math.max(this.retryIntervalMs, Number(maxRetryMs) || 300_000);
    this.random = typeof random === 'function' ? random : Math.random;
    this.reset();
  }

  reset() {
    this.deferredCount = 0;
    this.firstDeferredAt = 0;
  }

  requestClass(now = Date.now()) {
    // The standing sweep must escalate
    // its own admission class as deferrals pile up, or it can starve indefinitely under
    // load with nothing but a discarded console.warn to show for it. Flag OFF (or '0')
    // keeps the earlier constant so a bad escalation can be killed without a deploy.
    if (process.env.CTM_REPAIR_AGING === '0') return 'background';
    if (this.deferredCount <= 0) return 'background';
    const ageMs = this.firstDeferredAt
      ? Math.max(0, (Number(now) || Date.now()) - this.firstDeferredAt)
      : 0;
    if (this.deferredCount >= 6 || ageMs > 5 * 60 * 1000) return 'interactive';
    if (this.deferredCount >= 3) return 'bulk';
    return 'background';
  }

  recordSuccess(batch = {}) {
    this.reset();
    return batch.complete === true ? this.standingIntervalMs : this.busyIntervalMs;
  }

  recordError(error, now = Date.now()) {
    if (!this.firstDeferredAt) this.firstDeferredAt = Number(now) || Date.now();
    this.deferredCount += 1;
    const ceiling = Math.min(
      this.maxRetryMs,
      this.retryIntervalMs * (2 ** Math.max(0, this.deferredCount - 1)),
    );
    const nextDelayMs = Math.max(1, Math.round(ceiling * (0.5 + this.random())));
    return {
      deferred: error?.code === 'CTM_LOAD_PRESSURE_DEFERRED',
      count: this.deferredCount,
      ageMs: Math.max(0, (Number(now) || Date.now()) - this.firstDeferredAt),
      nextDelayMs,
    };
  }
}

class HistoryRepairCooldown {
  constructor({ cooldownMs = 60_000, maxEntries = 4_096 } = {}) {
    this.cooldownMs = Math.max(1_000, Number(cooldownMs) || 60_000);
    this.maxEntries = Math.max(16, Number(maxEntries) || 4_096);
    this.claimedAt = new Map();
  }

  eligible(sessionId, now = Date.now()) {
    const id = String(sessionId || '').trim();
    if (!id) return false;
    const timestamp = Number(now) || Date.now();
    const prior = Number(this.claimedAt.get(id) || 0);
    return !(prior && timestamp - prior < this.cooldownMs);
  }

  recordDispatchSuccess(sessionId, now = Date.now()) {
    const id = String(sessionId || '').trim();
    if (!id) return false;
    const timestamp = Number(now) || Date.now();
    this.claimedAt.set(id, timestamp);
    if (this.claimedAt.size > this.maxEntries) {
      for (const [key, at] of this.claimedAt) {
        if (timestamp - at >= this.cooldownMs) this.claimedAt.delete(key);
        if (this.claimedAt.size <= this.maxEntries) break;
      }
      while (this.claimedAt.size > this.maxEntries) {
        const oldest = this.claimedAt.keys().next().value;
        if (!oldest) break;
        this.claimedAt.delete(oldest);
      }
    }
    return true;
  }

  claim(sessionId, now = Date.now()) {
    if (!this.eligible(sessionId, now)) return false;
    return this.recordDispatchSuccess(sessionId, now);
  }
}

class HistoryRepairBudget {
  constructor({ maxAttempts = 6, windowMs = 60 * 60 * 1000, maxEntries = 4096 } = {}) {
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 6);
    this.windowMs = Math.max(1000, Number(windowMs) || 60 * 60 * 1000);
    this.maxEntries = Math.max(16, Number(maxEntries) || 4096);
    this.attempts = new Map();
  }

  _current(sessionId, now) {
    const id = String(sessionId || '').trim();
    if (!id) return [];
    const cutoff = now - this.windowMs;
    const current = (this.attempts.get(id) || []).filter((at) => at > cutoff);
    if (current.length) this.attempts.set(id, current);
    else this.attempts.delete(id);
    return current;
  }

  remaining(sessionId, now = Date.now()) {
    return Math.max(0, this.maxAttempts - this._current(sessionId, Number(now) || Date.now()).length);
  }

  consume(sessionId, now = Date.now()) {
    const id = String(sessionId || '').trim();
    const timestamp = Number(now) || Date.now();
    const current = this._current(id, timestamp);
    if (!id || current.length >= this.maxAttempts) return false;
    current.push(timestamp);
    this.attempts.set(id, current);
    while (this.attempts.size > this.maxEntries) this.attempts.delete(this.attempts.keys().next().value);
    return true;
  }
}

// repair_already_scheduled and
// repair_cooldown are common under normal churn — logging every occurrence is noise —
// but three deferral reasons previously logged NOTHING at all, so a session wedged on
// one of them for hours was invisible. Rate-limit to one console.warn per key (reason +
// session) per interval instead of discarding silently.
class HistoryRepairDeferralLogger {
  constructor({ intervalMs = 5 * 60 * 1000, maxEntries = 4096 } = {}) {
    this.intervalMs = Math.max(1_000, Number(intervalMs) || 5 * 60 * 1000);
    this.maxEntries = Math.max(16, Number(maxEntries) || 4096);
    this.loggedAt = new Map();
  }

  shouldLog(key, now = Date.now()) {
    const id = String(key || '').trim();
    if (!id) return false;
    const timestamp = Number(now) || Date.now();
    const last = Number(this.loggedAt.get(id) || 0);
    if (last && timestamp - last < this.intervalMs) return false;
    this.loggedAt.set(id, timestamp);
    if (this.loggedAt.size > this.maxEntries) {
      const oldest = this.loggedAt.keys().next().value;
      if (oldest) this.loggedAt.delete(oldest);
    }
    return true;
  }
}

module.exports = {
  HistoryRepairPolicy,
  HistoryRepairCooldown,
  HistoryRepairBudget,
  HistoryRepairDeferralLogger,
};
