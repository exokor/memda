'use strict';
const S = require('../state');
const resolveForeground = require('../parts/01-resolve-foreground');
const DEFAULT_SOFT_RSS_BYTES = 1_835_008_000;
const DEFAULT_HARD_RSS_BYTES = 2_684_354_560;
const DEFAULT_ADMIT_FLOOR_MS = 60_000;
const FOREGROUND_TOKEN_MAX_MS = 30_000;



S.brainOwnerWorkerClient = require('../../brain-owner-worker-client');
S.brainReadPoolClient = require('../../brain-read-pool-client');
S.eventLoopMonitor = require('../../event-loop-monitor');
{ const __split_t = require('../../host-pressure'); S.getHostPressureSampler = __split_t.getHostPressureSampler; }
S.memoryInventory = require('../../memory-inventory');




S.DEFAULT_STARVATION_MS = 15 * 60_000;
S.LEVEL_ORDER = Object.freeze({ ok: 0, soft: 1, hard: 2, critical: 3 });
S.CRITICALITIES = Object.freeze(['control', 'interactive', 'background', 'bulk']);

// The "a user is waiting" admission
// signal. A held foreground token defers admission of new dbHeavy background
// work; it never preempts a job that is already running.
// A token is per-`beginForeground()` call, lazily expired against `this.now()`
// (no real timers — keeps this testable with an injected clock and leaves no
// dangling handles if a caller leaks a token).


S.ResourceGovernor = class ResourceGovernor {
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.logger = options.logger || console;
    this.maxHeavy = Math.max(1, Number(options.maxHeavy) || 2);
    this.maxDbHeavy = 1;
    this.softRssBytes = Math.max(1, Number(options.softRssBytes) || resolveForeground._envBytes(
      this.env,
      'MEMDA_GOVERNOR_SOFT_BYTES',
      DEFAULT_SOFT_RSS_BYTES,
    ));
    this.hardRssBytes = Math.max(this.softRssBytes, Number(options.hardRssBytes) || resolveForeground._envBytes(
      this.env,
      'MEMDA_GOVERNOR_HARD_BYTES',
      DEFAULT_HARD_RSS_BYTES,
    ));
    this.admitFloorMs = Math.max(1_000, Number(
      options.admitFloorMs ?? this.env.MEMDA_GOVERNOR_ADMIT_FLOOR_MS,
    ) || DEFAULT_ADMIT_FLOOR_MS);
    this.starvationMs = Math.max(60_000, Number(
      options.starvationMs ?? this.env.MEMDA_GOVERNOR_STARVATION_MS,
    ) || S.DEFAULT_STARVATION_MS);
    this.incidentLog = options.incidentLog || null;
    this.applyPressure = options.applyPressure || S.memoryInventory.applyPressure;
    this.propagatePressure = options.propagatePressure || S.memoryInventory.propagatePressure;
    this.runtimeStatusProvider = typeof options.runtimeStatusProvider === 'function'
      ? options.runtimeStatusProvider
      : null;
    this.pressureProvider = typeof options.pressureProvider === 'function'
      ? options.pressureProvider
      : () => resolveForeground._defaultPressure(this.runtimeStatusProvider);
    const hostPressureSampler = options.hostPressureSampler
      || (options.hostPressureProvider ? null : S.getHostPressureSampler({ env: this.env, logger: this.logger }));
    this.hostPressureProvider = typeof options.hostPressureProvider === 'function'
      ? options.hostPressureProvider
      : () => hostPressureSampler?.getHostPressure?.() || { level: 'ok', sampledAt: 0 };
    this.activeHeavy = 0;
    this.activeDbHeavy = 0;
    this.active = new Map();
    this.nextLeaseId = 1;
    this.admitted = 0;
    this.rejected = 0;
    this.rejectedByReason = {};
    this.rejectedByClass = { interactive: 0, background: 0, bulk: 0 };
    // The last minute-bucket a given rejection reason logged an
    // episode line in (see _logRejectionEpisode).
    this._rejectionEpisodeMinuteByReason = new Map();
    this.rssSamples = [];
    this.lastPressureClearAt = Number.NEGATIVE_INFINITY;
    this.floorLastAdmitAt = null;
    this.floorAdmits = 0;
    this.floorOnlySinceAt = null;
    this.starvationIncidentRaised = false;
    this.currentLevel = 'ok';
    this.levelSinceAt = this.now();
    this.foregroundSignalEnabled = typeof options.foregroundSignalEnabled === 'boolean'
      ? options.foregroundSignalEnabled
      : resolveForeground.resolveForegroundSignalEnabled(this.env);
    // token -> array of begin timestamps (one entry per outstanding
    // beginForeground() call on that token; FIFO — endForeground() releases
    // the oldest outstanding begin first).
    this._foregroundTokens = new Map();
  }

  /**
   * Mark a token as "a user is waiting" — idempotent per call, reference
   * counted per token. Safe to call repeatedly/nested for the same token
   * (e.g. re-entrant activation paths); each call must be matched by an
   * `endForeground(token)`, but a lost one self-heals after
   * FOREGROUND_TOKEN_MAX_MS (see `_pruneExpiredForegroundTokens`).
   */
  beginForeground(token) {
    if (token == null || token === '') return;
    const key = String(token);
    const list = this._foregroundTokens.get(key) || [];
    list.push(this.now());
    this._foregroundTokens.set(key, list);
  }

  /**
   * Release one outstanding `beginForeground(token)`. Idempotent: calling
   * this more times than `beginForeground()` was called (including on a
   * token that was never begun) is a no-op — never underflows.
   */
  endForeground(token) {
    if (token == null || token === '') return;
    const key = String(token);
    const list = this._foregroundTokens.get(key);
    if (!list || list.length === 0) return;
    list.shift();
    if (list.length === 0) this._foregroundTokens.delete(key);
  }

  /** True while at least one un-expired foreground token is held. */
  foregroundActive() {
    return this._pruneExpiredForegroundTokens() > 0;
  }

  /**
   * Lazily drop begin-timestamps older than FOREGROUND_TOKEN_MAX_MS so a
   * caller that never releases its token cannot wedge admission forever.
   * Called on every foregroundActive() check — cheap (token counts are
   * small) and needs no real timers, keeping it testable with an injected
   * clock.
   */
  _pruneExpiredForegroundTokens() {
    const now = this.now();
    let activeCount = 0;
    for (const [key, list] of this._foregroundTokens) {
      const fresh = list.filter((beginAt) => now - beginAt < FOREGROUND_TOKEN_MAX_MS);
      const expired = list.length - fresh.length;
      if (expired > 0) {
        this.logger.warn?.(
          `[resource-governor] foreground token auto-released after ${FOREGROUND_TOKEN_MAX_MS}ms `
          + `(leaked endForeground?) token=${key} expired=${expired}`,
        );
      }
      if (fresh.length === 0) this._foregroundTokens.delete(key);
      else if (expired > 0) this._foregroundTokens.set(key, fresh);
      activeCount += fresh.length;
    }
    return activeCount;
  }

  setRuntimeStatusProvider(provider) {
    this.runtimeStatusProvider = typeof provider === 'function' ? provider : null;
  }

  acquire(request = {}) {
    const heavy = request.heavy === true;
    const dbHeavy = heavy && request.dbHeavy === true;
    const explicitCriticality = S.CRITICALITIES.includes(request.criticality);
    const criticality = explicitCriticality
      ? request.criticality
      : (heavy ? 'background' : 'interactive');
    const pressure = this._samplePressure();
    if (S.LEVEL_ORDER[pressure.level] >= S.LEVEL_ORDER.hard) {
      this._applyPressureIfNeeded(pressure);
    }
    let floorAdmitted = false;
    let reason = null;

    // Additional, distinct admission input — a user is waiting on a
    // foreground request. Deferral only (never preempts a running job; see
    // the release() path, which is untouched by this branch). Foreground-lane
    // jobs are exempt so the interactive work itself is never
    // self-blocked.
    if (
      this.foregroundSignalEnabled
      && dbHeavy
      && String(request.lane || '') !== 'foreground'
      && this.foregroundActive()
    ) {
      reason = 'foreground-active';
    }

    if (!explicitCriticality && heavy) {
      if (pressure.accountedBytes >= this.hardRssBytes) reason = 'rss-hard';
      else if (pressure.accountedBytes >= this.softRssBytes) reason = 'rss-soft';
      else if (pressure.eventLoopP99Ms > 100) reason = 'event-loop';
      else if (pressure.elu > 0.85) reason = 'elu';
      else if (pressure.processCpuRatio > 0.9) reason = 'process-cpu';
      else if (pressure.ownerDepth > 32) reason = 'owner-depth';
      else if (pressure.queryDepth > 32) reason = 'query-depth';
    } else if (criticality !== 'control') {
      if (pressure.level === 'critical') {
        reason = pressure.reason;
      } else if (criticality === 'bulk' && pressure.level !== 'ok') {
        reason = pressure.reason;
      } else if (criticality === 'background' && pressure.level === 'hard') {
        if (this._floorDue()) floorAdmitted = true;
        else reason = pressure.reason;
      }
    }

    if (!reason && heavy && criticality !== 'control') {
      const effectiveHeavyLimit = (
        criticality === 'background' && pressure.level === 'soft'
      ) ? 1 : this.maxHeavy;
      if (dbHeavy && this.activeDbHeavy >= this.maxDbHeavy) reason = 'db-heavy-capacity';
      else if (this.activeHeavy >= effectiveHeavyLimit) reason = 'heavy-capacity';
    }

    if (reason) {
      this._applyPressureIfNeeded(pressure);
      const retryAfterMs = this._retryAfterMs(criticality, pressure);
      this._reject(reason, criticality);
      throw resolveForeground._deferred(reason, retryAfterMs, pressure);
    }

    const id = this.nextLeaseId++;
    if (heavy) this.activeHeavy += 1;
    if (dbHeavy) this.activeDbHeavy += 1;
    this.admitted += 1;
    if (floorAdmitted) {
      this.floorLastAdmitAt = this.now();
      this.floorAdmits += 1;
      if (this.floorOnlySinceAt == null) this.floorOnlySinceAt = this.now();
      this._recordStarvationIfNeeded(pressure);
    } else if (criticality === 'background') {
      this.floorOnlySinceAt = null;
      this.starvationIncidentRaised = false;
    }
    this.active.set(id, {
      id,
      name: String(request.name || 'work').slice(0, 120),
      heavy,
      dbHeavy,
      criticality,
      floorAdmitted,
      acquiredAt: this.now(),
    });
    let released = false;
    return {
      ok: true,
      id,
      release: () => {
        if (released) return;
        released = true;
        const lease = this.active.get(id);
        this.active.delete(id);
        if (lease?.heavy) this.activeHeavy = Math.max(0, this.activeHeavy - 1);
        if (lease?.dbHeavy) this.activeDbHeavy = Math.max(0, this.activeDbHeavy - 1);
      },
    };
  }

  async run(request, fn) {
    const lease = this.acquire(request);
    try { return await fn(); }
    finally { lease.release(); }
  }

  getStatus() {
    const pressure = this._samplePressure();
    const sinceMs = Math.max(0, this.now() - this.levelSinceAt);
    const floorOnlyForMs = this.floorOnlySinceAt == null
      ? 0
      : Math.max(0, this.now() - this.floorOnlySinceAt);
    const rejectedByClass = { ...this.rejectedByClass };
    return {
      activeHeavy: this.activeHeavy,
      activeDbHeavy: this.activeDbHeavy,
      maxHeavy: this.maxHeavy,
      maxDbHeavy: this.maxDbHeavy,
      admitted: this.admitted,
      rejected: this.rejected,
      rejectedByReason: { ...this.rejectedByReason },
      rejected_by_reason: { ...this.rejectedByReason },
      rejectedByClass,
      rejected_by_class: rejectedByClass,
      level: pressure.level,
      reason: pressure.reason,
      hostLevel: pressure.hostLevel,
      host_level: pressure.hostLevel,
      rssBackstop: pressure.rssBackstop,
      rss_backstop: pressure.rssBackstop,
      accountedBytes: pressure.accountedBytes,
      accounted_bytes: pressure.accountedBytes,
      since_ms: sinceMs,
      floor: {
        lastAdmitAt: this.floorLastAdmitAt,
        last_admit_at: this.floorLastAdmitAt,
        admits: this.floorAdmits,
        intervalMs: this.admitFloorMs,
        interval_ms: this.admitFloorMs,
        only_since_at: this.floorOnlySinceAt,
        only_for_ms: floorOnlyForMs,
        starved: pressure.level === 'hard' && floorOnlyForMs >= this.starvationMs,
      },
      since: {
        level: this.currentLevel,
        at: this.levelSinceAt,
      },
      pressure,
      rssSlopePctPerHour: this._rssSlopePctPerHour(),
      active: Array.from(this.active.values()).map((lease) => ({ ...lease })),
      foregroundActive: this.foregroundActive(),
      foregroundSignalEnabled: this.foregroundSignalEnabled,
      foregroundTokenCount: this._foregroundTokens.size,
    };
  }

  _samplePressure() {
    const raw = this.pressureProvider() || {};
    const host = this.hostPressureProvider() || {};
    const sample = {
      accountedBytes: Math.max(0, Number(raw.rssBytes) || 0),
      mainRssBytes: Math.max(0, Number(raw.mainRssBytes) || 0),
      childRssBytes: Math.max(0, Number(raw.childRssBytes) || 0),
      eventLoopP99Ms: Math.max(0, Number(raw.eventLoopP99Ms) || 0),
      elu: Math.max(0, Number(raw.elu) || 0),
      processCpuRatio: Math.max(0, Number(raw.processCpuRatio) || 0),
      ownerDepth: Math.max(0, Number(raw.ownerDepth) || 0),
      queryDepth: Math.max(0, Number(raw.queryDepth) || 0),
    };
    sample.rssBytes = sample.accountedBytes;
    sample.host = {
      level: resolveForeground._level(host.level),
      kernelLevel: Number(host.kernelLevel) || null,
      swapUsedPct: host.swapUsedPct != null && Number.isFinite(Number(host.swapUsedPct))
        ? Number(host.swapUsedPct)
        : null,
      swapUsedBytes: host.swapUsedBytes != null && Number.isFinite(Number(host.swapUsedBytes))
        ? Number(host.swapUsedBytes)
        : null,
      swapTotalBytes: host.swapTotalBytes != null && Number.isFinite(Number(host.swapTotalBytes))
        ? Number(host.swapTotalBytes)
        : null,
      swapoutsDelta: host.swapoutsDelta != null && Number.isFinite(Number(host.swapoutsDelta))
        ? Number(host.swapoutsDelta)
        : null,
      pageoutSustainedSamples: Math.max(0, Number(host.pageoutSustainedSamples) || 0),
      sampledAt: Math.max(0, Number(host.sampledAt) || 0),
    };
    sample.hostLevel = sample.host.level;
    sample.rssBackstop = sample.accountedBytes >= this.hardRssBytes
      ? 'hard'
      : (sample.accountedBytes >= this.softRssBytes ? 'soft' : 'ok');
    let localLevel = 'ok';
    let localReason = '';
    if (sample.eventLoopP99Ms > 100) [localLevel, localReason] = ['soft', 'event-loop'];
    else if (sample.elu > 0.85) [localLevel, localReason] = ['soft', 'elu'];
    else if (sample.processCpuRatio > 0.9) [localLevel, localReason] = ['soft', 'process-cpu'];
    else if (sample.ownerDepth > 32) [localLevel, localReason] = ['soft', 'owner-depth'];
    else if (sample.queryDepth > 32) [localLevel, localReason] = ['soft', 'query-depth'];
    sample.level = resolveForeground._maxLevel(sample.hostLevel, sample.rssBackstop, localLevel);
    sample.reason = sample.hostLevel === sample.level && sample.hostLevel !== 'ok'
      ? `host-${sample.hostLevel}`
      : (sample.rssBackstop === sample.level && sample.rssBackstop !== 'ok'
        ? `rss-${sample.rssBackstop}`
        : (localReason || 'ok'));

    const now = this.now();
    const previousLevel = this.currentLevel;
    if (sample.level !== previousLevel) {
      this.currentLevel = sample.level;
      this.levelSinceAt = now;
      if (S.LEVEL_ORDER[sample.level] < S.LEVEL_ORDER.hard) {
        this.floorOnlySinceAt = null;
        this.starvationIncidentRaised = false;
      }
    }
    this.rssSamples.push({ at: now, rssBytes: sample.accountedBytes });
    const cutoff = now - 60 * 60 * 1000;
    while (this.rssSamples.length > 2 && this.rssSamples[0].at < cutoff) this.rssSamples.shift();
    if (this.rssSamples.length > 3600) this.rssSamples.splice(0, this.rssSamples.length - 3600);
    return sample;
  }

  _floorDue() {
    return this.floorLastAdmitAt == null || this.now() - this.floorLastAdmitAt >= this.admitFloorMs;
  }

  _retryAfterMs(criticality, pressure) {
    if (criticality === 'background' && pressure.level === 'hard' && this.floorLastAdmitAt != null) {
      return Math.max(1_000, this.admitFloorMs - (this.now() - this.floorLastAdmitAt));
    }
    return pressure.level === 'critical' || pressure.level === 'hard' ? 5_000 : 1_000;
  }

  _applyPressureIfNeeded(pressure) {
    if (S.LEVEL_ORDER[pressure.level] < S.LEVEL_ORDER.hard) return;
    const now = this.now();
    if (now - this.lastPressureClearAt < 60_000) return;
    this.lastPressureClearAt = now;
    try {
      this.applyPressure(pressure.reason);
      Promise.resolve(this.propagatePressure(pressure.reason)).then(
        (result) => this.logger.warn?.(
          `[resource-governor] propagated ${pressure.reason}: ${JSON.stringify(result || {})}`,
        ),
        (error) => this.logger.warn?.(
          `[resource-governor] pressure propagation failed (${pressure.reason}): ${error.message}`,
        ),
      );
    } catch (error) {
      this.logger.warn?.(`[resource-governor] pressure application failed (${pressure.reason}): ${error.message}`);
    }
  }

  _recordStarvationIfNeeded(pressure) {
    if (pressure.level !== 'hard' || this.floorOnlySinceAt == null || this.starvationIncidentRaised) return;
    const onlyForMs = Math.max(0, this.now() - this.floorOnlySinceAt);
    if (onlyForMs < this.starvationMs) return;
    this.starvationIncidentRaised = true;
    try {
      const incidentLog = this.incidentLog || require('../../incident-log').getIncidentLog();
      incidentLog.recordDeduplicated({
        type: 'memda_background_starved',
        kind: 'resource-governor',
        operation: 'background-admission-floor',
        error_code: 'MEMDA_BACKGROUND_STARVED',
        reason: pressure.reason,
        only_for_ms: onlyForMs,
        floor_admits: this.floorAdmits,
      }, { fingerprint: 'memda_background_starved' });
    } catch (error) {
      this.logger.warn?.(`[resource-governor] starvation incident failed: ${error.message}`);
    }
  }

  _rssSlopePctPerHour() {
    if (this.rssSamples.length < 2) return 0;
    const first = this.rssSamples[0];
    const last = this.rssSamples[this.rssSamples.length - 1];
    const hours = Math.max(1 / 3600, (last.at - first.at) / 3600000);
    if (first.rssBytes <= 0) return 0;
    return Math.round((((last.rssBytes - first.rssBytes) / first.rssBytes) / hours) * 1000) / 10;
  }

  _reject(reason, criticality) {
    this.rejected += 1;
    this.rejectedByReason[reason] = (this.rejectedByReason[reason] || 0) + 1;
    if (Object.hasOwn(this.rejectedByClass, criticality)) {
      this.rejectedByClass[criticality] += 1;
    }
    this._logRejectionEpisode(reason, criticality);
  }

  // One log line per (reason, minute)
  // episode, not one line per rejection — a saturated lane can reject
  // hundreds of times a minute and per-request logging is unreadable noise.
  // Named with the longest-held active lease so the log line points at the
  // actual holder, not just the reason string.
  _logRejectionEpisode(reason, criticality) {
    const minuteBucket = Math.floor(this.now() / 60_000);
    if (this._rejectionEpisodeMinuteByReason.get(reason) === minuteBucket) return;
    this._rejectionEpisodeMinuteByReason.set(reason, minuteBucket);
    let longest = null;
    for (const lease of this.active.values()) {
      if (!longest || lease.acquiredAt < longest.acquiredAt) longest = lease;
    }
    const holder = longest
      ? `${longest.name}(criticality=${longest.criticality},ageMs=${Math.max(0, this.now() - longest.acquiredAt)})`
      : 'none';
    this.logger.warn?.(
      `[resource-governor] rejection episode reason=${reason} criticality=${criticality} longestActive=${holder}`,
    );
  }
};

S.shared = null;

S.__module.exports = {
  ResourceGovernor: S.ResourceGovernor,
  CRITICALITIES: S.CRITICALITIES,
  DEFAULT_ADMIT_FLOOR_MS,
  DEFAULT_STARVATION_MS: S.DEFAULT_STARVATION_MS,
  DEFAULT_HARD_RSS_BYTES,
  DEFAULT_SOFT_RSS_BYTES,
  FOREGROUND_TOKEN_MAX_MS,
  resolveForegroundSignalEnabled: resolveForeground.resolveForegroundSignalEnabled,
  getResourceGovernor: resolveForeground.getResourceGovernor,
  resetResourceGovernorForTests: resolveForeground.resetResourceGovernorForTests,
};