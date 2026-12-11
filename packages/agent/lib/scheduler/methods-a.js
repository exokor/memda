// @a4-section scheduler/methods-a mode=class (54 members of class Scheduler) -- moved verbatim from ../scheduler.js (V lines 349-1419) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let DEFAULT_SLOW_JOB_MS, DEFAULT_SLOW_TICK_MS, NETWORK_CLASSES, PERF_LOG_THROTTLE_MS, SHEDDING_LEVELS, _instance,
  _isTimeoutError, _normalizeLane, applyDevNetworkAdmission, hydrateNextEligibleAt, lastProgressAt,
  perfLogsEnabled, runtimeDiagnosticsEnabled, runtimeHealth;
srv.$mirrors({
  DEFAULT_SLOW_JOB_MS: (v) => { DEFAULT_SLOW_JOB_MS = v; },
  DEFAULT_SLOW_TICK_MS: (v) => { DEFAULT_SLOW_TICK_MS = v; }, NETWORK_CLASSES: (v) => { NETWORK_CLASSES = v; },
  PERF_LOG_THROTTLE_MS: (v) => { PERF_LOG_THROTTLE_MS = v; }, SHEDDING_LEVELS: (v) => { SHEDDING_LEVELS = v; },
  _instance: (v) => { _instance = v; }, _isTimeoutError: (v) => { _isTimeoutError = v; },
  _normalizeLane: (v) => { _normalizeLane = v; },
  applyDevNetworkAdmission: (v) => { applyDevNetworkAdmission = v; },
  hydrateNextEligibleAt: (v) => { hydrateNextEligibleAt = v; }, lastProgressAt: (v) => { lastProgressAt = v; },
  perfLogsEnabled: (v) => { perfLogsEnabled = v; },
  runtimeDiagnosticsEnabled: (v) => { runtimeDiagnosticsEnabled = v; },
  runtimeHealth: (v) => { runtimeHealth = v; },
});
srv.$members(() => class a4$Members {
// @a4-prelude-end

  static getInstance() { return _instance; }
  static setInstance(s) { srv.$set('_instance', s); }

  /**
   * Register a job.
   * @param {Object} desc
   * @param {string}   desc.name
   * @param {Function} desc.run          - async ({ trigger }) => result
   * @param {number}   desc.intervalMs
   * @param {string}   [desc.pool]       - Resource pool name
   * @param {number}   [desc.priority=5] - 1 (highest) to 10 (lowest)
   * @param {number}   [desc.lane]       - 0 foreground, 1 normal, 2 background
   * @param {string[]} [desc.dependsOn]  - Jobs that must complete once before this runs
   * @param {string[]} [desc.cascadeFrom] - Jobs whose results trigger immediate eligibility
   * @param {number}   [desc.startDelayMs=0]
   * @param {number}   [desc.timeoutMs]  - Watchdog timeout
   * @param {number}   [desc.debounceMs] - Min gap between event-driven wakes
   * @param {boolean}  [desc.enabled=true]
   * @param {Function} [desc.shouldRun]  - () => boolean guard
   * @param {Function} [desc.onResult]   - (result) => void
   * @param {Function} [desc.onError]    - (err) => void
   * @param {boolean}  [desc.worker]     - run body through opts.workerPool
   * @param {string}   [desc.workerJobName] - worker-side job name (defaults to desc.name)
   * @param {Object|Function} [desc.workerPayload] - extra serializable payload for worker-side job execution
   * @param {boolean}  [desc.workerFallbackLocal=false] - constant-time control fallback only
   * @param {boolean}  [desc.workerHeavy=true] - whether execution consumes a heavy-job token
   * @param {string}   [desc.networkClass='llm'] - 'local'|'llm'|'external'. Governs
   *   local-only dev gating in start()/_applyNetworkClassGate(); unrelated to CTM_DEV_INSTANCE.
   * @returns {Scheduler}
   */
  register(desc) {
    if (!desc.name || !desc.run || !desc.intervalMs) {
      throw new Error('Job requires name, run, and intervalMs');
    }
    // The raw declared class, read before the defaults below. A missing or
    // invalid class is still normalized to 'llm' for every other purpose (unchanged),
    // but it is not an explicit llm declaration, so the isolated-dev named-job exception
    // must not admit it. Internal to the job entry — never set on the caller's descriptor.
    const declaredLlmClass = desc.networkClass === 'llm';
    // Clone to avoid mutating caller's object
    desc = {
      priority: 5,
      enabled: true,
      worker: require('./scheduler-worker-name-guard').resolveWorkerFlag(this, desc), // Also warns once per unsupported worker:true name
      criticality: 'background',
      networkClass: 'llm',
      ...desc,
    };
    desc.lane = _normalizeLane(desc.lane, desc.priority);
    if (!NETWORK_CLASSES.has(desc.networkClass)) desc.networkClass = 'llm';
    if (desc.worker && !desc.timeoutMs && !desc.workerTimeoutMs && this._defaultWorkerJobTimeoutMs > 0) {
      desc.timeoutMs = this._defaultWorkerJobTimeoutMs;
    }
    // Db-heavy by default — nearly every scheduler job in this
    // codebase touches the brain DB directly or via the runtime worker pool,
    // and the zombie detector's admission-layer codes (MEMDA_SQLITE_
    // CONNECTION_BUDGET, MEMDA_RESOURCE_DEFERRED) only ever fire for
    // db-touching work anyway. Callers can opt a genuinely non-db job out
    // with `dbHeavy: false` so it can't falsely clear (or pad) the
    // scheduler-wide systemic-rejection tracker below.
    desc.dbHeavy = desc.dbHeavy !== false;

    const now = Date.now();
    const initialState = {
      status: 'idle',
      lastRunAt: null,
      lastFinishedAt: null,
      // Distinct from lastFinishedAt (which updates on failure too) —
      // this is only ever bumped when a run actually completes without
      // throwing (see the finally-block in _dispatch()/run completion below).
      // Hydrated from the persisted row so restarts don't reset staleness.
      lastSuccessAt: null,
      lastSkipAt: null, // The last time this job SKIPPED (scheduler-skip.js#lastProgressAt)
      lastDurationMs: null,
      lastResult: null,
      lastError: null,
      runCount: 0,
      errorCount: 0,
      consecutiveFailures: 0,
      deferralCount: 0,
      lastDeferredAt: null,
      lastDeferredReason: null,
      consecutiveTimeouts: 0,
      lastTimeoutAt: null,
      timeoutCooldownUntil: null,
      nextEligibleAt: now + (desc.startDelayMs || 0),
      completedOnce: false,
    };

    // Hydrate from persistent store if enabled. Only adopts last_run_at /
    // last_finished_at / next_eligible_at / consecutive_errors / counts —
    // never adopts in-flight state (status:running) since the previous
    // process is dead. If the persisted next_eligible_at is in the past,
    // the job is "missed" and runMissedJobs() will pick it up. If it's in
    // the future, the existing schedule is preserved across restart.
    if (this._persistJobState && this._persistBrain) {
      try {
        const stored = this._persistBrain.getSchedulerJobState(desc.name);
        if (stored) {
          initialState.lastRunAt = stored.last_run_at || null;
          initialState.lastFinishedAt = stored.last_finished_at || null;
          initialState.nextEligibleAt = hydrateNextEligibleAt({ stored: stored.next_eligible_at, now, startDelayMs: desc.startDelayMs, intervalMs: desc.intervalMs });
          initialState.consecutiveErrors = stored.consecutive_errors || 0;
          initialState.lastError = stored.last_error || null;
          initialState.runCount = stored.run_count || 0;
          initialState.errorCount = stored.error_count || 0;
          initialState.completedOnce = (stored.run_count || 0) > 0;
          initialState.lastSuccessAt = (stored.consecutive_errors || 0) === 0 ? (stored.last_finished_at || null) : null;
        }
      } catch (e) {
        console.warn(`[scheduler] Could not hydrate state for "${desc.name}": ${e.message}`);
      }
    }

    this._jobs.set(desc.name, {
      descriptor: desc,
      declaredLlmClass,
      state: initialState,
      runPromise: null,
      _wakeTrigger: null,
      _lastWakeAt: 0,
      _epoch: 0, // incremented on force-reset; stale promises check this
    });

    // Ensure pool tracking exists for custom pools
    if (desc.pool && !this._poolActive.has(desc.pool)) {
      this._poolActive.set(desc.pool, new Set());
      if (this._poolLimits[desc.pool] === undefined) this._poolLimits[desc.pool] = 1;
    }

    return this;
  }

  unregister(name) {
    this._jobs.delete(name);
    // Clean up pool tracking
    for (const [, active] of this._poolActive) {
      active.delete(name);
    }
  }

  /**
   * `scheduler_job_state` keeps a row per job name that ever
   * ran, so renamed/removed registrations leave tombstones behind that make every
   * "what is the scheduler doing" read
   * lie. Every register() call in agent.js happens before start(), so the registered
   * set at start() is authoritative. Best-effort: a failure here must not block boot.
   */
  _reapStaleJobStates() {
    if (!this._persistJobState || !this._persistBrain
      || typeof this._persistBrain.reapSchedulerJobStates !== 'function') return;
    try {
      const reaped = this._persistBrain.reapSchedulerJobStates([...this._jobs.keys()]);
      if (Array.isArray(reaped) && reaped.length > 0) {
        console.log(`[scheduler] reaped ${reaped.length} stale job-state rows: ${reaped.join(', ')}`);
      }
    } catch (e) {
      console.warn(`[scheduler] Could not reap stale job-state rows: ${e.message}`); // REPORT: tombstones persist until the next boot
    }
  }

  start() {
    if (this._tickTimer) return;
    this._startedAt = Date.now();
    this._reapStaleJobStates();
    this._applyNetworkClassGate();
    this._tickTimer = setInterval(() => this._tick(), this._tickMs);
  }

  /**
   * Dev hermeticity. When the process is running under
   * CTM_NETWORK_MODE=local-only (dev.sh's default), a dev Memda must not
   * quietly behave exactly like primary — 26+ scheduler jobs make real LLM
   * calls or route through providers that MAY hit the network. Pause every
   * non-'local' job once at start(), and emit exactly one boot line naming what
   * was skipped. This method owns the two raw flag reads (the enforcement opt-out and
   * the isolated-dev marker) and hands them, with its job map, pause(), log sink, env
   * and admission list, to ./scheduler-dev-network-admission, which owns the
   * decision itself.
   */
  _applyNetworkClassGate() {
    return applyDevNetworkAdmission({
      jobs: this._jobs,
      pause: (name) => this.pause(name),
      log: (line) => console.log(line),
      env: process.env,
      networkClassEnforce: process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE,
      devInstance: process.env.CTM_DEV_INSTANCE,
      devNetworkJobNames: this._devNetworkJobNames,
    });
  }

  wake(name, reason = 'manual') {
    const job = this._jobs.get(name);
    if (!job || this._shuttingDown) return { ok: true, woke: false, reason: this._shuttingDown ? 'shutting_down' : 'unknown_job', next_eligible_at: job ? job.state.nextEligibleAt ?? null : null };

    if (job.descriptor.debounceMs) {
      if (Date.now() - job._lastWakeAt < job.descriptor.debounceMs) return { ok: true, woke: false, reason: 'debounced', next_eligible_at: job.state.nextEligibleAt ?? null };
      job._lastWakeAt = Date.now();
    }

    if (job.state.status === 'running') return { ok: true, woke: false, reason: 'running', next_eligible_at: job.state.nextEligibleAt ?? null };

    job._wakeTrigger = reason;
    // Honor minRefireGapMs even on explicit wake — spin-loop guard.
    const earliest = (job.state.lastFinishedAt || 0) + this._minRefireGapMs;
    job.state.nextEligibleAt = Math.max(Date.now(), earliest, job.state.timeoutCooldownUntil || 0);

    // Memda analog of OpenClaw's nextWakeAtMs() setTimeout re-arm
    // (src/cron/service/timer.ts:627-695): when an external caller pokes
    // a job, evaluate immediately rather than waiting up to tickMs (5s in
    // production) for the next setInterval tick. Only schedules if the job
    // is now eligible — otherwise we'd just re-do the work the periodic
    // tick will do.
    if (this._tickTimer && !this._immediateTickScheduled && job.state.nextEligibleAt <= Date.now()) {
      this._immediateTickScheduled = true;
      setImmediate(() => {
        this._immediateTickScheduled = false;
        if (!this._shuttingDown) this._tick();
      });
    }
    return { ok: true, woke: true, reason: null, next_eligible_at: job.state.nextEligibleAt ?? null }; // What the HTTP /wake route answers with
  }

  pause(name) {
    const job = this._jobs.get(name);
    if (job) job.descriptor.enabled = false;
  }

  resume(name) {
    const job = this._jobs.get(name);
    if (job) job.descriptor.enabled = true;
  }

  hasJob(name) {
    return this._jobs.has(name);
  }

  updateInterval(name, newMs) {
    const entry = this._jobs.get(name);
    if (!entry) return false;
    entry.descriptor.intervalMs = newMs;
    return true;
  }

  getState(name) {
    if (name) {
      const job = this._jobs.get(name);
      if (!job) return null;
      return this._stateSnapshot(job);
    }
    const result = {};
    for (const [n, job] of this._jobs) {
      result[n] = this._stateSnapshot(job);
    }
    return result;
  }

  getJobs() {
    return Object.entries(this.getState())
      .map(([name, state]) => ({ name, ...state }))
      .sort((a, b) => a.lane - b.lane || a.priority - b.priority || a.name.localeCompare(b.name));
  }

  /**
   * Read all per-job model overrides from kv_store. Returns a plain
   * object { jobName: { model, modelCandidates } }. Cached for 1s
   * to avoid hitting the DB on every job tick.
   */
  _readModelOverrides() {
    if (!this._persistBrain) return null;
    const now = Date.now();
    if (this._modelOverridesCache && now - this._modelOverridesCacheAt < 1000) {
      return this._modelOverridesCache;
    }
    let overrides = null;
    try {
      const db = this._persistBrain.getDb();
      const row = db
        .prepare("SELECT value FROM kv_store WHERE key = ?")
        .get('scheduler_model_overrides');
      if (row && row.value) overrides = JSON.parse(row.value);
    } catch { /* expected: overrides stays null, which this function already treats as "no override configured" — a missing/corrupt kv row degrades to that same default state */ }
    this._modelOverridesCache = overrides;
    this._modelOverridesCacheAt = now;
    return overrides;
  }

  /**
   * Set the per-job model override. Set value=null to clear an existing
   * override. Persisted to kv_store; affects next tick.
   *
   * @param {string} jobName
   * @param {{model?: string, modelCandidates?: string[]} | null} override
   */
  setModelOverride(jobName, override) {
    if (!this._persistBrain) {
      throw new Error('Scheduler has no persist brain — cannot set model override');
    }
    const db = this._persistBrain.getDb();
    let current = {};
    try {
      const row = db.prepare("SELECT value FROM kv_store WHERE key = ?").get('scheduler_model_overrides');
      if (row && row.value) current = JSON.parse(row.value);
    } catch { /* expected: current stays {}, which is the same empty-overrides state the code below builds a fresh overrides object from — a corrupt kv row is treated the same as no prior overrides existing */ }
    if (override == null) {
      delete current[jobName];
    } else {
      current[jobName] = {
        model: override.model || null,
        modelCandidates: Array.isArray(override.modelCandidates) ? override.modelCandidates : null,
      };
    }
    db.prepare(
      "INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)"
    ).run('scheduler_model_overrides', JSON.stringify(current), new Date().toISOString());
    // Bust cache so the very next tick sees the new value
    this._modelOverridesCacheAt = 0;
    return current;
  }

  /** Get the current model overrides. Read-only API for callers/UI. */
  getModelOverrides() {
    return this._readModelOverrides() || {};
  }

  _stateSnapshot(job) {
    const { lastResult, ...rest } = job.state; // exclude lastResult — can be large
    return { ...rest, ...this._descriptorInfo(job.descriptor) };
  }

  _descriptorInfo(desc) {
    return {
      enabled: desc.enabled,
      pool: desc.pool || null,
      lane: desc.lane,
      priority: desc.priority,
      intervalMs: desc.intervalMs,
      timeoutMs: desc.timeoutMs || null,
      workerTimeoutMs: desc.workerTimeoutMs || null,
      worker: !!desc.worker,
      workerJobName: desc.workerJobName || null,
    };
  }

  getPoolState() {
    const result = {};
    for (const [pool, active] of this._poolActive) {
      const queued = [];
      for (const [name, job] of this._jobs) {
        if (job.descriptor.pool === pool && job.state.status === 'queued') {
          queued.push(name);
        }
      }
      result[pool] = {
        active: [...active],
        max: this._poolLimits[pool],
        queued,
      };
    }
    if (this._workerPool && typeof this._workerPool.getStatus === 'function') {
      result.worker_threads = this._workerPool.getStatus();
    }
    return result;
  }

  getActiveSnapshot() {
    const jobs = [];
    for (const [name, job] of this._jobs) {
      if (job.state.status === 'running' || job.state.status === 'queued') {
        jobs.push({
          name,
          status: job.state.status,
          pool: job.descriptor.pool || null,
          worker: !!job.descriptor.worker,
          workerTimeoutMs: job.descriptor.workerTimeoutMs ?? job.descriptor.timeoutMs ?? null,
          age_ms: job.state.lastRunAt ? Math.max(0, Date.now() - job.state.lastRunAt) : 0,
        });
      }
    }
    return {
      jobs,
      pools: this.getPoolState(),
    };
  }

  uptime() {
    return this._startedAt ? Date.now() - this._startedAt : 0;
  }

  // Cheap, always-on last-tick getter for liveness/readiness probes.
  // Unlike getMetrics(), this never depends on the runtime-diagnostics flag.
  getLastTickAt() {
    return {
      atMs: this._lastTickAtMs,
      ageMs: this._lastTickAtMs != null ? Math.max(0, Date.now() - this._lastTickAtMs) : null,
    };
  }

  // Cheap, always-on zombie-detector snapshot for /healthz and
  // diagnostics. Like getLastTickAt(), never depends on the diagnostics flag.
  getZombieStatus() {
    return {
      firstSystemicRejectAt: this._zombie.firstSystemicRejectAt,
      rejectsInWindow: this._zombie.rejectsInWindow,
      healCount: this._zombie.healCount,
      lastHealAt: this._zombie.lastHealAt,
      suspect: this._zombie.firstSystemicRejectAt != null,
      lastCode: this._zombie.lastCode, lastJob: this._zombie.lastJob };
  }

  // Jobs disabled after a SQLITE_READONLY (write-forbidden) failure —
  // re-enabled only by a daemon restart. Cheap, always-on (like
  // getLastTickAt()/getZombieStatus()) for /healthz and diagnostics.
  getDisabledJobs() {
    const disabled = [];
    for (const [name, job] of this._jobs) {
      if (!job.state.disabledReason) continue;
      disabled.push({
        name,
        reason: job.state.disabledReason,
        since: job.state.disabledAt || null,
        error: job.state.disabledError || null,
      });
    }
    return disabled;
  }

  // Golden-four "jobs_stale" signal — cheap, always-on count of jobs whose
  // time-since-last-SUCCESS exceeds `multiplier` (default 3) times their own EFFECTIVE
  // interval (max(intervalMs, 2 x tickMs) — see below), plus the single worst offender.
  // EFFECTIVE exists because a job is dispatched only ON a tick (start(): setInterval(
  // ..., this._tickMs)) and, sharing the size-1 maintenance pool with another always-due
  // poller, only every OTHER tick: a job dispatched on alternating ticks
  // finishes only every other tick too, so a threshold of 3 x its own interval
  // called every healthy gap stale (a false banner).
  // The baseline must be time-since-last-SUCCESS, never
  // lastFinishedAt — a FAILED run refreshes that too, so a job that fails every single
  // time it runs would never go stale. No success on record: baseline = boot + startDelayMs
  // A success from BEFORE this boot (hydration) counts only after the job's first due run here
  // + min(threshold, 5 min): downtime and a seeded copy's old rows are not missed runs.
  getJobsStaleness(options = {}) {
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const multiplier = Math.max(1, Number(options.multiplier) || 3);
    // Baseline for a job with no recorded success: the scheduler's own start
    // time (this._startedAt, set in start() — see uptime()). If the
    // scheduler was never started (degenerate/test-only case), fall back to
    // `nowMs` so age computes to 0 (never falsely stale) rather than NaN.
    // NOTE: this._startedAt is `null` before start(), and `Number(null)` is
    // `0` (finite!) — must check truthiness/positivity, not just
    // Number.isFinite(), or an unstarted scheduler would read every job's
    // baseline as epoch 0 (maximally, falsely stale).
    const bootAtMs = Number.isFinite(this._startedAt) && this._startedAt > 0 ? this._startedAt : nowMs;
    let count = 0;
    let worst = null;
    // Every stale job, not just the worst — { name, age_ms, threshold_ms, overBy } so
    // the entries can be ordered worst-first below.
    const staleEntries = [];
    for (const [name, job] of this._jobs) {
      if (job.descriptor.enabled === false) continue;
      const intervalMs = Number(job.descriptor.intervalMs) || 0;
      if (intervalMs <= 0) continue;
      const firstDueAt = bootAtMs + (Number(job.descriptor.startDelayMs) || 0);
      const referenceAt = lastProgressAt(job.state) || firstDueAt; // A recent skip is progress, not a hang
      if (!Number.isFinite(referenceAt) || referenceAt <= 0) continue;
      const ageMs = Math.max(0, nowMs - referenceAt);
      const thresholdMs = Math.max(intervalMs, this._tickMs * 2) * multiplier;
      if (this._startedAt > 0 && referenceAt < bootAtMs && nowMs <= firstDueAt + Math.min(thresholdMs, 300000)) continue;
      if (ageMs > thresholdMs) {
        count += 1;
        const overBy = ageMs - thresholdMs;
        staleEntries.push({ name, age_ms: ageMs, threshold_ms: thresholdMs, overBy });
        if (!worst || overBy > worst._overBy) {
          worst = { name, age_ms: ageMs, threshold_ms: thresholdMs, _overBy: overBy };
        }
      }
    }
    if (worst) delete worst._overBy;
    // Worst-first, capped at 16 — names[0] is worst.name when count > 0 (both
    // pick the first maximum in insertion order; Array.prototype.sort is
    // stable), and [] when nothing is stale.
    staleEntries.sort((a, b) => b.overBy - a.overBy);
    // The same worst-first order and cap as
    // `names`, but each entry keeps its age/threshold so CTM's banner can name every stale job with
    // its age instead of just the count + worst name.
    const entries = staleEntries.slice(0, 16).map((e) => ({ name: e.name, age_ms: e.age_ms, threshold_ms: e.threshold_ms }));
    const names = entries.map((e) => e.name);
    return { count, worst, names, entries };
  }

  _metricsEnabled() {
    return runtimeDiagnosticsEnabled();
  }

  _safeMetricName(name) {
    return String(name || 'job')
      .replace(/[^a-zA-Z0-9_.:-]/g, '_')
      .slice(0, 80) || 'job';
  }

  _maybeLogSlow(kind, name, durationMs, thresholdMs, meta = {}) {
    if (!perfLogsEnabled() || durationMs < thresholdMs) return;
    const key = `${kind}:${name}`;
    const now = Date.now();
    const last = this._metrics.perfLogLastAt.get(key) || 0;
    if (now - last < PERF_LOG_THROTTLE_MS) return;
    this._metrics.perfLogLastAt.set(key, now);
    const safeMeta = {};
    for (const [k, v] of Object.entries(meta || {})) {
      if (typeof v === 'number' || typeof v === 'boolean') safeMeta[k] = v;
      else if (typeof v === 'string') safeMeta[k] = v.slice(0, 80);
    }
    console.warn(`[scheduler-perf] ${kind} ${name} took ${durationMs}ms ${JSON.stringify(safeMeta)}`);
  }

  _recordTickMetric(summary, durationMs, ok = true, err = null) {
    if (!this._metricsEnabled()) return;
    const meta = {
      jobs: summary?.jobs || 0,
      candidates: summary?.candidates || 0,
      dispatched: summary?.dispatched || 0,
      queued: summary?.queued || 0,
      poolFull: summary?.poolFull || 0,
      watchdogReset: summary?.watchdogReset || 0,
      resetQueued: summary?.resetQueued || 0,
    };
    this._metrics.tickCount++;
    if (!ok) this._metrics.tickErrorCount++;
    this._metrics.lastTickAt = new Date().toISOString();
    this._metrics.lastTickDurationMs = durationMs;
    this._metrics.maxTickDurationMs = Math.max(this._metrics.maxTickDurationMs || 0, durationMs);
    this._metrics.lastTickSummary = summary || null;
    this._metrics.lastError = err ? (err.message || String(err)).slice(0, 160) : null;
    if (summary?.ineligible) {
      for (const [reason, count] of Object.entries(summary.ineligible)) {
        this._metrics.ineligibleCounts[reason] = (this._metrics.ineligibleCounts[reason] || 0) + count;
      }
    }
    this._metrics.poolFullCount += summary?.poolFull || 0;
    runtimeHealth.recordOperation('scheduler.tick', durationMs, {
      ok,
      error: err ? (err.code || err.name || 'error') : undefined,
      meta,
    });
    this._maybeLogSlow('tick', 'scheduler.tick', durationMs, DEFAULT_SLOW_TICK_MS, meta);
  }

  _recordDispatchMetric() {
    if (!this._metricsEnabled()) return;
    this._metrics.dispatchCount++;
  }

  _recordJobMetric(name, durationMs, ok = true, err = null, meta = {}) {
    if (!this._metricsEnabled()) return;
    const safeName = this._safeMetricName(name);
    let bucket = this._metrics.jobs.get(safeName);
    if (!bucket) {
      bucket = {
        name: safeName,
        count: 0,
        failed: 0,
        totalMs: 0,
        maxMs: 0,
        lastDurationMs: 0,
        lastAt: null,
        lastError: null,
        lastMeta: {},
      };
      this._metrics.jobs.set(safeName, bucket);
    }
    bucket.count++;
    bucket.totalMs += durationMs;
    bucket.maxMs = Math.max(bucket.maxMs, durationMs);
    bucket.lastDurationMs = durationMs;
    bucket.lastAt = new Date().toISOString();
    bucket.lastMeta = { ...meta };
    if (!ok) {
      bucket.failed++;
      bucket.lastError = err ? (err.message || err.code || err.name || String(err)).slice(0, 160) : 'error';
      this._metrics.errorCount++;
      if (_isTimeoutError(err)) this._metrics.timeoutCount++;
    } else {
      this._metrics.completionCount++;
      bucket.lastError = null;
    }
    this._maybeLogSlow('job', safeName, durationMs, DEFAULT_SLOW_JOB_MS, meta);
  }

  getMetrics(options = {}) {
    if (!this._metricsEnabled()) {
      return {
        enabled: false,
        uptimeMs: this.uptime(),
        jobsRegistered: this._jobs.size,
      };
    }
    const compact = options.compact === true;
    const jobLimit = Math.max(1, Math.min(100, Number(options.jobLimit) || 20));
    const jobs = compact ? [] : Array.from(this._metrics.jobs.values())
      .map((job) => ({
        name: job.name,
        count: job.count,
        failed: job.failed,
        avgMs: job.count ? Math.round(job.totalMs / job.count) : 0,
        maxMs: job.maxMs,
        lastDurationMs: job.lastDurationMs,
        lastAt: job.lastAt,
        lastError: job.lastError,
        lastMeta: job.lastMeta || {},
      }))
      .sort((a, b) => b.maxMs - a.maxMs || b.count - a.count)
      .slice(0, jobLimit);
    return {
      enabled: true,
      uptimeMs: this.uptime(),
      startedAt: this._startedAt ? new Date(this._startedAt).toISOString() : null,
      tickCount: this._metrics.tickCount,
      tickErrorCount: this._metrics.tickErrorCount,
      dispatchCount: this._metrics.dispatchCount,
      completionCount: this._metrics.completionCount,
      errorCount: this._metrics.errorCount,
      timeoutCount: this._metrics.timeoutCount,
      poolFullCount: this._metrics.poolFullCount,
      maxTickDurationMs: this._metrics.maxTickDurationMs,
      lastTickAt: this._metrics.lastTickAt,
      lastTickDurationMs: this._metrics.lastTickDurationMs,
      lastTickSummary: this._metrics.lastTickSummary,
      lastError: this._metrics.lastError,
      ineligibleCounts: { ...this._metrics.ineligibleCounts },
      activeJobs: compact ? [] : this.getActiveSnapshot(),
      jobs,
      zombie: this.getZombieStatus(),
      disabledJobs: this.getDisabledJobs(),
      workerPool: this._workerPool && typeof this._workerPool.getStatus === 'function'
        ? this._workerPool.getStatus({ compact })
        : null,
    };
  }

  async shutdown() {
    if (this._shuttingDown) return;
    this._shuttingDown = true;
    this.emit('shuttingDown');

    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }

    // Reset queued jobs
    for (const [, job] of this._jobs) {
      if (job.state.status === 'queued') {
        job.state.status = 'idle';
      }
    }

    // Wait for in-flight jobs
    const inFlight = [];
    for (const [name, job] of this._jobs) {
      if (job.state.status === 'running' && job.runPromise) {
        inFlight.push(name);
      }
    }

    if (inFlight.length > 0) {
      const deadline = Date.now() + this._shutdownTimeoutMs;
      while (Date.now() < deadline) {
        const stillRunning = inFlight.filter(n => this._jobs.get(n)?.state.status === 'running');
        if (stillRunning.length === 0) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const stillRunning = inFlight.filter(n => this._jobs.get(n)?.state.status === 'running');
      if (stillRunning.length > 0) {
        console.warn(`[scheduler] Force-closing with ${stillRunning.length} job(s) still running: ${stillRunning.join(', ')}`);
      }
    }

    if (this._persistStateTimer) {
      clearTimeout(this._persistStateTimer);
      this._persistStateTimer = null;
    }
    await this._drainPersistState({ timeoutMs: this._shutdownTimeoutMs });

    this.emit('shutdown');
    if (this._workerPool && this._closeWorkerPoolOnShutdown && typeof this._workerPool.close === 'function') {
      try { await this._workerPool.close({ timeoutMs: this._shutdownTimeoutMs }); } catch { /* expected: this is the last statement in shutdown() — 'shutdown' has already been emitted and there is nothing after this block that depends on the worker pool having closed cleanly */ }
    }
  }

  _tick() {
    if (this._shuttingDown) return;

    const startedAt = Date.now();
    this._lastTickAtMs = startedAt;
    let summary = null;
    try {
      summary = this._tickInner();
      this._recordTickMetric(summary, Date.now() - startedAt, true);
      return summary;
    } catch (err) {
      this._recordTickMetric(summary, Date.now() - startedAt, false, err);
      // Log and recover — don't let a single bad tick kill the scheduler loop.
      // setInterval keeps firing, so the next tick will retry.
      console.error('[scheduler] Tick error (recovering):', err);
      this.emit('tickError', err);
      return null;
    }
  }

  // How far past its own interval a job is, as a ratio — the sort
  // key used to order background candidates most-overdue-first while the
  // governor sheds. Reference point mirrors getJobsStaleness()'s baseline:
  // the last recorded success, else the scheduler's own start time (a job with
  // no success yet is "overdue" since boot, not since epoch), else `now`.
  // The denominator is the same effective interval getJobsStaleness() uses
  // (max(intervalMs, 2 x tickMs)); a non-positive/NaN interval reads as 0 (never overdue).
  _overdueRatio(job, now) {
    const intervalMs = Number(job.descriptor.intervalMs) || 0;
    if (intervalMs <= 0) return 0;
    // The same reference as getJobsStaleness() — a gate-off job is not "most overdue".
    const ref = lastProgressAt(job.state) || ((Number.isFinite(this._startedAt) && this._startedAt > 0) ? this._startedAt : now);
    return Math.max(0, now - ref) / Math.max(intervalMs, this._tickMs * 2);
  }

  _tickInner() {
    const now = Date.now();
    const summary = {
      jobs: this._jobs.size,
      resetQueued: 0,
      watchdogReset: 0,
      candidates: 0,
      dispatched: 0,
      queued: 0,
      poolFull: 0,
      ineligible: {},
      poolFullByPool: {},
    };

    // 0. Reset queued→idle so they're reconsidered this tick
    for (const [, job] of this._jobs) {
      if (job.state.status === 'queued') {
        job.state.status = 'idle';
        summary.resetQueued++;
      }
    }

    // 1. Watchdog: check for stuck jobs
    for (const [name, job] of this._jobs) {
      if (job.state.status === 'running' && job.descriptor.timeoutMs && job.state.lastRunAt) {
        if (now - job.state.lastRunAt > job.descriptor.timeoutMs) {
          console.error(`[scheduler] Job "${name}" stuck for ${now - job.state.lastRunAt}ms, force-resetting`);
          this._forceReset(name);
          summary.watchdogReset++;
        }
      }
    }

    // 2. Collect due candidates (idle, past nextEligibleAt, dependencies met, guard passes)
    const candidates = [];
    for (const [, job] of this._jobs) {
      const reason = this._ineligibleReason(job, now);
      if (reason) {
        summary.ineligible[reason] = (summary.ineligible[reason] || 0) + 1;
        continue;
      }
      // Job-breaker gate. Only reached once a job is otherwise fully
      // due to run (status/enabled/cooldown/dependencies/shouldRun all
      // passed) — admit() only logs+counts a skip here, i.e. at most once
      // per job per natural scheduling opportunity, not once per tick.
      if (this._jobBreaker.enabled) {
        const admission = this._jobBreaker.admit(job.descriptor.name);
        if (!admission.allowed) {
          summary.ineligible['job-breaker-open'] = (summary.ineligible['job-breaker-open'] || 0) + 1;
          // Re-arm nextEligibleAt so this job isn't rechecked (and re-logged)
          // every tick until its next natural interval — mirrors what a
          // completed run does for scheduling purposes, without touching
          // the breaker's own cooldown clock (tracked separately in
          // job.state via _jobBreaker, not via nextEligibleAt).
          const rearmMs = Math.max(this._minRefireGapMs, Number(job.descriptor.intervalMs) || 0);
          job.state.nextEligibleAt = Math.max(now, job.state.nextEligibleAt || 0) + rearmMs;
          continue;
        }
      }
      candidates.push(job);
    }
    summary.candidates = candidates.length;

    // 3. Sort by lane first (foreground before background), then priority.
    // While the governor is shedding
    // (SHEDDING_LEVELS), background candidates are ordered most-overdue-first
    // (age since last success ÷ interval, descending) so the single
    // one-per-floor admission rotates instead of always going to the
    // lowest-lane job; non-background candidates keep lane→priority→LRU→name.
    // Equal lane+priority → least recently run first (never-run first),
    // else always-due pollers in a size-1 pool starve daily jobs.
    const shedding = SHEDDING_LEVELS.has(String(this._governorLevelProvider()));
    const legacy = (a, b) => a.descriptor.lane - b.descriptor.lane
      || a.descriptor.priority - b.descriptor.priority
      || (a.state.lastRunAt || 0) - (b.state.lastRunAt || 0)
      || a.descriptor.name.localeCompare(b.descriptor.name);
    const isBackground = (job) => (job.descriptor.criticality || 'background') === 'background';
    candidates.sort((a, b) => {
      if (!shedding) return legacy(a, b);
      const aBg = isBackground(a);
      const bBg = isBackground(b);
      if (aBg !== bBg) return aBg ? 1 : -1;
      if (!aBg) return legacy(a, b);
      return this._overdueRatio(b, now) - this._overdueRatio(a, now) || legacy(a, b);
    });

    // 4. Dispatch respecting pool limits. Worker-thread requests register
    // asynchronously inside WorkerThreadSlot.request(), so reserve the slots we
    // consume during this tick to avoid oversubscribing the pool before the
    // parent-side pending counters catch up.
    const workerSlotsRemaining = new Map();
    for (const job of candidates) {
      const pool = job.descriptor.pool;
      if (pool && !this._poolHasCapacity(pool)) {
        job.state.status = 'queued';
        summary.queued++;
        summary.poolFull++;
        summary.poolFullByPool[pool] = (summary.poolFullByPool[pool] || 0) + 1;
        continue;
      }
      if (job.descriptor.worker && this._workerPool) {
        const workerPoolName = pool || 'foreground';
        if (!workerSlotsRemaining.has(workerPoolName)) {
          workerSlotsRemaining.set(workerPoolName, this._workerPoolCapacityAvailable(workerPoolName));
        }
        if ((workerSlotsRemaining.get(workerPoolName) || 0) <= 0) {
          job.state.status = 'queued';
          summary.queued++;
          summary.poolFull++;
          summary.poolFullByPool.worker_threads = (summary.poolFullByPool.worker_threads || 0) + 1;
          const key = `worker_threads:${workerPoolName}`;
          summary.poolFullByPool[key] = (summary.poolFullByPool[key] || 0) + 1;
          continue;
        }
        workerSlotsRemaining.set(workerPoolName, workerSlotsRemaining.get(workerPoolName) - 1);
      }
      this._dispatch(job);
      summary.dispatched++;
    }
    return summary;
  }

  _poolHasCapacity(pool) {
    const active = this._poolActive.get(pool);
    const limit = this._poolLimits[pool];
    if (!active || limit === undefined) return true;
    return active.size < limit;
  }

  _workerPoolHasCapacity(pool) {
    return this._workerPoolCapacityAvailable(pool) > 0;
  }

  _workerPoolCapacityAvailable(pool) {
    if (!this._workerPool || typeof this._workerPool.getStatus !== 'function') return Number.POSITIVE_INFINITY;
    try {
      if (pool && typeof this._workerPool.getCapacityFor === 'function') {
        return this._workerPool.getCapacityFor(pool);
      }
      const status = this._workerPool.getStatus();
      const size = Number(status?.size) || (Array.isArray(status?.workers) ? status.workers.length : 0);
      if (size <= 0) return Number.POSITIVE_INFINITY;
      const queuedOrRunning = Number.isFinite(Number(status?.queuedOrRunning))
        ? Number(status.queuedOrRunning)
        : (Array.isArray(status?.workers)
            ? status.workers.reduce((sum, worker) => {
                return sum
                  + (Number(worker.pendingClientRequests) || 0)
                  + (worker.active ? 1 : 0)
                  + (Number(worker.pending) || 0);
              }, 0)
            : 0);
      return Math.max(0, size - queuedOrRunning);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  _markWorkerPoolQueued(job, skipped) {
    job.state.status = 'queued';
    skipped.push({ job, reason: 'worker-pool-full' });
  }

  _dependenciesMet(descriptor) {
    if (!descriptor.dependsOn || descriptor.dependsOn.length === 0) return true;
    return descriptor.dependsOn.every(dep => {
      const depJob = this._jobs.get(dep);
      return depJob && depJob.state.completedOnce;
    });
  }

  _ineligibleReason(job, now, opts = {}) {
    if (job.state.status !== 'idle') return 'not-idle';
    if (job.state.disabledReason) return 'write-forbidden';
    if (!job.descriptor.enabled) return 'disabled';
    if (job.state.timeoutCooldownUntil && now < job.state.timeoutCooldownUntil) return 'timeout-cooldown';
    if (!opts.ignoreNextEligibleAt && job.state.nextEligibleAt && now < job.state.nextEligibleAt) {
      return 'not-due';
    }
    if (!this._dependenciesMet(job.descriptor)) return 'dependencies';
    if (job.descriptor.shouldRun && !job.descriptor.shouldRun()) return 'should-run';
    return null;
  }

  _recordJobError(name, err, state) {
    if (!this._failureAlertEnabled) return;
    try {
      this._failureAlertModule.recordJobError({
        jobName: name,
        err,
        state,
        brain: this._failureAlertBrain,
        opts: this._failureAlertOpts,
      });
    } catch (e) {
      console.warn(`[scheduler] failure-alert error-hook failed: ${e.message}`);
    }
  }

  _persistState(name, job) {
    if (!this._persistJobState || (!this._persistBrain && !this._persistStateWriter)) return;
    const snapshot = {
      job_name: name,
      last_run_at: job.state.lastRunAt,
      last_finished_at: job.state.lastFinishedAt,
      next_eligible_at: job.state.nextEligibleAt,
      consecutive_errors: job.state.consecutiveErrors || 0,
      last_error: job.state.lastError || null,
      run_count: job.state.runCount,
      error_count: job.state.errorCount,
    };
    if (this._persistStateBuffered) {
      this._pendingPersistStates.set(name, snapshot);
      this._schedulePersistStateFlush();
      return;
    }
    this._writePersistState(snapshot);
  }

  _schedulePersistStateFlush() {
    if (this._persistStateTimer) return;
    this._persistStateTimer = setTimeout(() => {
      this._persistStateTimer = null;
      const flushed = this._flushPersistState();
      if (flushed && typeof flushed.catch === 'function') flushed.catch(() => { /* expected: _flushPersistState()'s own promise chain (see _writePersistStatesAsync) already logs and re-queues any write failure via its own .catch/.finally — this second .catch exists only to prevent an unhandledRejection on an already-handled error */ });
    }, this._persistStateFlushMs);
    this._persistStateTimer.unref?.();
  }

  _flushPersistState() {
    if ((!this._persistBrain && !this._persistStateWriter) || this._pendingPersistStates.size === 0) {
      return this._persistStateInFlight || Promise.resolve();
    }
    const states = Array.from(this._pendingPersistStates.values());
    this._pendingPersistStates.clear();
    if (this._persistStateWriter) return this._writePersistStatesAsync(states);
    for (const state of states) this._writePersistState(state);
    return Promise.resolve();
  }

  _writePersistStatesAsync(states) {
    if (!Array.isArray(states) || states.length === 0) return this._persistStateInFlight || Promise.resolve();
    if (this._persistStateInFlight) {
      for (const state of states) this._queuePersistStateIfNewer(state);
      return this._persistStateInFlight;
    }
    this._persistStateInFlight = Promise.resolve()
      .then(() => this._persistStateWriter(states))
      .catch((e) => {
        for (const state of states) this._queuePersistStateIfNewer(state);
        const now = Date.now();
        if (now - this._persistStateLastWarnAt > PERF_LOG_THROTTLE_MS) {
          this._persistStateLastWarnAt = now;
          const names = states.map((s) => s.job_name).filter(Boolean).slice(0, 8).join(', ');
          console.warn(`[scheduler] Could not persist ${states.length} job state(s) via async writer${names ? ` (${names})` : ''}: ${e.message}`);
        }
      })
      .finally(() => {
        this._persistStateInFlight = null;
        if (this._pendingPersistStates.size > 0 && !this._shuttingDown) this._schedulePersistStateFlush();
      });
    return this._persistStateInFlight;
  }

  _queuePersistStateIfNewer(state) {
    if (!state || !state.job_name) return;
    const current = this._pendingPersistStates.get(state.job_name);
    if (!current || this._persistStateFreshness(state) >= this._persistStateFreshness(current)) {
      this._pendingPersistStates.set(state.job_name, state);
    }
  }

  _persistStateFreshness(state) {
    return Math.max(
      0,
      Number(state?.last_finished_at) || 0,
      Number(state?.last_run_at) || 0,
      Number(state?.next_eligible_at) || 0,
      Number(state?.run_count) || 0,
      Number(state?.error_count) || 0,
    );
  }

  async _drainPersistState({ timeoutMs = 1000 } = {}) {
    if (this._persistStateTimer) {
      clearTimeout(this._persistStateTimer);
      this._persistStateTimer = null;
    }
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (this._pendingPersistStates.size > 0 || this._persistStateInFlight) {
      if (!this._persistStateInFlight && this._pendingPersistStates.size > 0) {
        await this._flushPersistState();
      } else if (this._persistStateInFlight) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await Promise.race([
          this._persistStateInFlight,
          new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 100))),
        ]);
      }
      if (Date.now() >= deadline && (this._pendingPersistStates.size > 0 || this._persistStateInFlight)) break;
    }
    if (this._pendingPersistStates.size > 0 || this._persistStateInFlight) {
      console.warn(`[scheduler] Shutdown skipped ${this._pendingPersistStates.size} pending scheduler state write(s) after ${timeoutMs}ms`);
    }
  }

  _writePersistState(state) {
    try {
      this._persistBrain.upsertSchedulerJobState(state);
    } catch (e) {
      console.warn(`[scheduler] Could not persist state for "${state.job_name}": ${e.message}`);
    }
  }

  _completeSchedulerCatchupWorkItem(job, result) {
    const id = job && job._runtimeCatchupWorkItemId;
    if (!id || !this._persistBrain || typeof this._persistBrain.completeRuntimeWorkItem !== 'function') return;
    try {
      this._persistBrain.completeRuntimeWorkItem(id, {
        cursor: {
          completedBy: 'scheduler',
          runCount: result && typeof result === 'object' ? result.count : undefined,
        },
      });
      job._runtimeCatchupWorkItemId = null;
    } catch (e) {
      const name = job?.descriptor?.name || id;
      console.warn(`[scheduler] Could not complete catch-up work item for "${name}": ${e.message}`);
    }
  }

  _failSchedulerCatchupWorkItem(job, err) {
    const id = job && job._runtimeCatchupWorkItemId;
    if (!id || !this._persistBrain || typeof this._persistBrain.failRuntimeWorkItem !== 'function') return;
    try {
      this._persistBrain.failRuntimeWorkItem(id, {
        error: err,
        retryAfterMs: this._minRefireGapMs,
      });
      job._runtimeCatchupWorkItemId = null;
    } catch (e) {
      const name = job?.descriptor?.name || id;
      console.warn(`[scheduler] Could not update failed catch-up work item for "${name}": ${e.message}`);
    }
  }
// @a4-epilogue-begin
}, {
  proto: [
    'register', 'unregister', '_reapStaleJobStates', 'start', '_applyNetworkClassGate', 'wake', 'pause',
    'resume', 'hasJob', 'updateInterval', 'getState', 'getJobs', '_readModelOverrides', 'setModelOverride',
    'getModelOverrides', '_stateSnapshot', '_descriptorInfo', 'getPoolState', 'getActiveSnapshot', 'uptime',
    'getLastTickAt', 'getZombieStatus', 'getDisabledJobs', 'getJobsStaleness', '_metricsEnabled',
    '_safeMetricName', '_maybeLogSlow', '_recordTickMetric', '_recordDispatchMetric', '_recordJobMetric',
    'getMetrics', 'shutdown', '_tick', '_overdueRatio', '_tickInner', '_poolHasCapacity',
    '_workerPoolHasCapacity', '_workerPoolCapacityAvailable', '_markWorkerPoolQueued', '_dependenciesMet',
    '_ineligibleReason', '_recordJobError', '_persistState', '_schedulePersistStateFlush', '_flushPersistState',
    '_writePersistStatesAsync', '_queuePersistStateIfNewer', '_persistStateFreshness', '_drainPersistState',
    '_writePersistState', '_completeSchedulerCatchupWorkItem', '_failSchedulerCatchupWorkItem',
  ],
  static: ['getInstance', 'setInstance'],
  after: { proto: [
    '_dispatch', '_applyFailureCooldown', '_runJob', '_workerPhaseMetric', '_schedulerModelSnapshot',
    '_attachSchedulerTelemetryContext', '_adaptiveBackoffMs', '_failureBackoffMs', '_budgetBackoffMs',
    '_recordZombieOutcome', '_maybeHealZombie', '_triggerZombieHeal', '_triggerZombieUnrecoverable',
    '_appendZombieRuntimeEvent', '_checkCascades', '_forceReset', 'runMissedJobs',
    '_reserveRestartCatchupCapacity',
  ], static: [] },
});
}; // @a4-epilogue-end
