// @a4-section direct-shadow/methods-a mode=class (42 members of class DirectShadowTap) -- moved verbatim from ../direct-shadow.js (V lines 584-1556) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let METRICS_METRIC_CTX, PgBackend, PgParityLogger, allowIncludes, createPgPool, elapsedMs, identityKey,
  isDirectShadowSuppressed, isShadowBaseBehindError, jsonControlClone, missingForwardedId, monotonicNow,
  normalizeMetric, opContext, orderingKey, primaryMsFromOptions, readStorageEnv, replayOutbox, warnOnce;
srv.$mirrors({
  METRICS_METRIC_CTX: (v) => { METRICS_METRIC_CTX = v; }, PgBackend: (v) => { PgBackend = v; },
  PgParityLogger: (v) => { PgParityLogger = v; }, allowIncludes: (v) => { allowIncludes = v; },
  createPgPool: (v) => { createPgPool = v; }, elapsedMs: (v) => { elapsedMs = v; },
  identityKey: (v) => { identityKey = v; }, isDirectShadowSuppressed: (v) => { isDirectShadowSuppressed = v; },
  isShadowBaseBehindError: (v) => { isShadowBaseBehindError = v; },
  jsonControlClone: (v) => { jsonControlClone = v; }, missingForwardedId: (v) => { missingForwardedId = v; },
  monotonicNow: (v) => { monotonicNow = v; }, normalizeMetric: (v) => { normalizeMetric = v; },
  opContext: (v) => { opContext = v; }, orderingKey: (v) => { orderingKey = v; },
  primaryMsFromOptions: (v) => { primaryMsFromOptions = v; }, readStorageEnv: (v) => { readStorageEnv = v; },
  replayOutbox: (v) => { replayOutbox = v; }, warnOnce: (v) => { warnOnce = v; },
});
srv.$members(() => class a4$Members {
// @a4-prelude-end

  recordRead(name, args, primaryResult, opts = {}) {
    const ctx = this._ctxFor(name);
    if (!ctx) return;
    const key = this._cfg && this._cfg.deferKey
      ? orderingKey(ctx, args || [])
      : identityKey(ctx, args || []);
    if (this._pendingPipelineKeys.has(key)) this._flushPipelineWrites();
    const snapshotAt = Date.now();
    const primaryMs = primaryMsFromOptions(opts);
    this._trackCoverage(ctx);
    this._bump(ctx, 'reads');
    if (!this._sample()) return;
    if (this._pendingCoalescedKeys.has(key)) {
      this.stats.coalescedReads += 1;
      this._queueStat(ctx, 'coalescedReads', 1);
      return;
    }
    if (this._readCoalesce && this._readCompareKeys.has(key)) {
      this.stats.coalescedReads += 1;
      this._queueStat(ctx, 'coalescedReads', 1);
      return;
    }
    if (this._readExecutor.depth >= this._readDropDepth) {
      this.stats.droppedReads += 1;
      this._recordExecutorMetric('executor_drop', null, {
        key,
        label: `${name}:compare`,
        metricCtx: ctx,
        lane: 'read',
      }, {
        depth: this._readExecutor.depth,
        timeoutMs: this._readExecutor.timeoutMs,
      });
      return;
    }
    this._readCompareKeys.add(key);
    this._track(() => this._compareRead(ctx, args || [], primaryResult, { primaryMs, key, snapshotAt }), {
      key,
      label: `${name}:compare`,
      metricCtx: ctx,
      lane: 'read',
    }).finally(() => this._readCompareKeys.delete(key));
  }

  recordWrite(name, args, opts = {}) {
    const ctx = this._ctxFor(name);
    if (!ctx) return;
    if (missingForwardedId(name, args || [])) {
      warnOnce(this, `missing-forward:${name}`,
        `[storage] ${this._prefix} ${name} tapped without a forwarded id (args[1]); Postgres mirror will mint its own id and drift`);
    }
    const key = this._cfg && this._cfg.deferKey
      ? orderingKey(ctx, args || [])
      : identityKey(ctx, args || []);
    this._stampWriteKey(key);
    const primaryMs = primaryMsFromOptions(opts);
    this._trackCoverage(ctx);
    this._bump(ctx, 'writes');
    const writeOpts = { primaryMs, orderingKey: key };
    if (opts.durable === false) writeOpts.durable = false;
    if (this._coalesceWriteOps.has(name)) {
      this._queueCoalescedWrite(ctx, args || [], key, writeOpts);
      return;
    }
    const durable = writeOpts.durable !== false
      && allowIncludes(this._cfg && this._cfg.durableOps, ctx && ctx.name);
    if (this._cfg && this._cfg.pipeline && !durable) {
      this._queuePipelineWrite(ctx, args || [], key, writeOpts);
      return;
    }
    this._track(() => this._secondaryWrite(ctx, args || [], writeOpts), {
      key,
      label: `${name}:write`,
      metricCtx: ctx,
      lane: 'write',
    });
  }

  async drain({ timeoutMs = 5000 } = {}) {
    await this._flushCoalescedWrites();
    this._flushPipelineWrites();
    await Promise.all([
      this._writeExecutor.drain({ timeoutMs }),
      this._readExecutor.drain({ timeoutMs }),
      this._metaExecutor.drain({ timeoutMs }),
    ]);
    await Promise.allSettled([...this._writeTails.values()]);
    await Promise.allSettled([...this._pendingRechecks]);
    await this._flushPendingStats();
    await this._flushPendingMetrics();
    return Promise.all([
      this._writeExecutor.drain({ timeoutMs }),
      this._readExecutor.drain({ timeoutMs }),
      this._metaExecutor.drain({ timeoutMs }),
    ]);
  }

  close({ timeoutMs = 5000 } = {}) {
    if (this._closePromise) return this._closePromise;
    this._closing = true;
    const parity = this._parity;
    const pg = this._pg;
    this._parity = null;
    this._pg = null;
    this._enabled = false;
    this._closePromise = this.drain({ timeoutMs }).then(async () => {
      if (this._statFlushTimer) {
        clearTimeout(this._statFlushTimer);
        this._statFlushTimer = null;
      }
      if (this._metricFlushTimer) {
        clearTimeout(this._metricFlushTimer);
        this._metricFlushTimer = null;
      }
      if (this._outboxPruneTimer) {
        clearTimeout(this._outboxPruneTimer);
        this._outboxPruneTimer = null;
      }
      if (this._outboxReplayTimer) {
        clearTimeout(this._outboxReplayTimer);
        this._outboxReplayTimer = null;
      }

      this._loaded = false;
      this._cfg = null;

      if (parity && parity !== this._injectedParity && typeof parity.close === 'function') {
        await parity.close();
      }
      if (pg && pg !== this._injectedPg && typeof pg.close === 'function') {
        await pg.close();
      }
    }).finally(() => {
      this._closing = false;
      this._closePromise = null;
    });
    return this._closePromise;
  }

  async replayOutbox(opts = {}) {
    this._ensure();
    if (!this._enabled) {
      return { scanned: 0, replayed: 0, done: 0, error: 0, dead: 0, skipped: 0, disabled: true };
    }
    return replayOutbox({
      parity: this._parity,
      backend: this._pg,
      source: opts.source || 'direct',
      op: opts.op,
      ops: opts.ops,
      status: opts.status || 'error',
      due: opts.due !== false,
      limit: opts.limit,
      maxAttempts: opts.maxAttempts,
      runner: opts.runner,
      staleCheck: opts.staleCheck,
      onPermanentError: opts.onPermanentError,
    });
  }

  snapshotStats() {
    const pool = this._pg && this._pg.pool ? this._pg.pool : null;
    return {
      prefix: this._prefix,
      enabled: this._enabled,
      loaded: this._loaded,
      backend: this._cfg && this._cfg.backend,
      stats: { ...this.stats },
      executors: {
        write: this._executorSnapshot(this._writeExecutor),
        read: this._executorSnapshot(this._readExecutor),
        meta: this._executorSnapshot(this._metaExecutor),
      },
      pending: {
        coalescedWrites: this._coalescedWrites.size,
        coalescedKeys: this._pendingCoalescedKeys.size,
        readCompareKeys: this._readCompareKeys.size,
        stats: this._pendingStats.size,
        metrics: this._pendingMetrics.size,
      },
      recheck: {
        attempts: this._recheckAttempts,
        delayMs: this._recheckMs,
      },
      pool: pool ? {
        total: Number(pool.totalCount) || 0,
        idle: Number(pool.idleCount) || 0,
        waiting: Number(pool.waitingCount) || 0,
      } : null,
    };
  }

  _executorSnapshot(executor) {
    return {
      pending: executor.pendingCount,
      queued: executor.queuedCount,
      running: executor.runningCount,
      depth: executor.depth,
      maxConcurrent: executor.maxConcurrent,
      maxPending: executor.maxPending,
      timeoutMs: executor.timeoutMs,
      stats: { ...executor.stats },
    };
  }

  _ctxFor(name) {
    if (this._closing) return null;
    if (isDirectShadowSuppressed()) return null;
    if (!this._ops.has(name)) return null;
    if (this._isOpDisabled(name)) return null;
    const cfg = this._ensure();
    if (!cfg || !this._enabled) return null;
    if (!allowIncludes(cfg.allow, name)) return null;
    return opContext(name);
  }

  _ensure() {
    if (this._closing) return this._cfg || { backend: 'sqlite', sampleRate: 0, allow: [] };
    if (this._loaded) return this._cfg;
    this._loaded = true;
    this._cfg = readStorageEnv(this._prefix, this._envSource);
    this._recheckMs = this._cfg.recheckMs;
    this._parityDetailMode = this._cfg.parityDetailMode || this._parityDetailMode;
    this._compareSelf = this._cfg.compareSelf === true;
    this._divergenceLogRateLimitMs = this._cfg.divergenceLogRateLimitMs;

    if (this._cfg.backend === 'sqlite') return this._cfg;
    if (this._cfg.backend !== 'shadow-pg') {
      warnOnce(
        this,
        'unsupported-mode',
        `[storage] ${this._prefix} direct shadow is disabled for ${this._cfg.backend}; synchronous direct calls remain SQLite-backed`,
      );
      return this._cfg;
    }

    try {
      this._pg = this._injectedPg || (this._pgFactory
        ? this._pgFactory(this._cfg)
        : new PgBackend({
          url: this._cfg.pgUrl,
          sourceIdentity: this._sourceIdentity,
          logger: this._logger,
          poolOptions: this._cfg.pgPoolOptions,
          readCacheMs: this._cfg.readCacheMs,
          preparedStatements: this._cfg.preparedStatements,
          nativePipelineEnabled: this._cfg.nativePipeline,
          nativePipelineSize: this._cfg.nativePipelineSize,
          nativePipelineTimeoutMs: this._cfg.nativePipelineTimeoutMs,
          metricRecorder: (ctx, phase, ms, opts = {}) => this._queueMetric(ctx, {
            source: 'direct',
            phase,
            ms,
            error: opts.error === true,
            pending: this._executorDepth(),
          }),
        }));
      this._parity = this._injectedParity || (this._parityFactory
        ? this._parityFactory(this._pg, this._cfg)
        : new PgParityLogger(
          createPgPool(this._cfg.pgUrl, this._cfg.pgTelemetryPoolOptions),
          { sourceIdentity: this._sourceIdentity, logger: this._logger, ownsPool: true },
        ));
      this._enabled = true;
      this._scheduleOutboxPrune(true);
      this._scheduleOutboxReplay(true);
    } catch (e) {
      warnOnce(this, 'init-error', `[storage] ${this._prefix} direct shadow disabled: ${e.message}`);
    }
    return this._cfg;
  }

  async _secondaryWrite(ctx, args, opts = {}) {
    const key = opts.orderingKey || identityKey(ctx, args || []);
    this._stampWriteKey(key);
    const start = monotonicNow();
    let outboxId = null;
    const hasOutbox = this._parity && typeof this._parity.enqueueOutbox === 'function';
    const outboxDisabled = opts.durable === false;
    const durable = outboxDisabled ? false : allowIncludes(this._cfg && this._cfg.durableOps, ctx && ctx.name);
    if (hasOutbox && durable) {
      const outboxStart = monotonicNow();
      outboxId = await this._outbox(ctx, args, { source: 'direct' });
      await this._metric(ctx, 'outbox_enqueue', elapsedMs(outboxStart));
    }
    let handlerStart = null;
    let handlerRecorded = false;
    try {
      handlerStart = monotonicNow();
      await this._pg.run(ctx, ...args);
      await this._metric(ctx, 'pg_handler', elapsedMs(handlerStart));
      handlerRecorded = true;
      const ms = elapsedMs(start);
      if (outboxId) {
        const markStart = monotonicNow();
        await this._outboxDone(outboxId);
        await this._metric(ctx, 'outbox_mark', elapsedMs(markStart));
        this._scheduleOutboxPrune();
      }
      await this._primaryMetric(ctx, 'primary_write', opts);
      await this._metric(ctx, 'secondary_write', ms);
      this._clearStaleKey(key);
    } catch (e) {
      const ms = elapsedMs(start);
      if (!handlerRecorded && handlerStart) {
        await this._metric(ctx, 'pg_handler', elapsedMs(handlerStart), { error: true });
      }
      await this._primaryMetric(ctx, 'primary_write', opts);
      await this._metric(ctx, 'secondary_write', ms, { error: true });
      if (isShadowBaseBehindError(e) && ctx && ctx.name === 'appendSessionMessageRows') {
        const repaired = await this._handleSessionRowsBaseBehind(ctx, args, e, outboxId);
        if (repaired) return;
      }
      this._disableOpForPermanentSchemaError(ctx, e);
      await this._bump(ctx, 'writeErrors');
      if (hasOutbox && !outboxId && !outboxDisabled) {
        const outboxStart = monotonicNow();
        outboxId = await this._outbox(ctx, args, { source: 'direct', lazyFailure: true });
        await this._metric(ctx, 'outbox_enqueue', elapsedMs(outboxStart), { error: !outboxId });
      }
      if (outboxId) {
        const markStart = monotonicNow();
        await this._outboxError(outboxId, e);
        await this._metric(ctx, 'outbox_mark', elapsedMs(markStart));
        this._scheduleOutboxReplay(true);
      }
      this._stampStaleKey(key, e);
      await this._log(ctx, { kind: 'write-error', argsHash: this._hashArgs(args), error: e.message });
    }
  }

  _queuePipelineWrite(ctx, args, key, opts = {}) {
    this._pipelineWrites.push({ ctx, args, key, opts });
    this._pendingPipelineKeys.add(key);
    if (this._pipelineFlushScheduled) return;
    this._pipelineFlushScheduled = true;
    queueMicrotask(() => {
      this._pipelineFlushScheduled = false;
      this._flushPipelineWrites();
    });
  }

  _flushPipelineWrites() {
    this._pipelineFlushScheduled = false;
    const pending = this._pipelineWrites.splice(0);
    if (!pending.length) return;
    for (const rec of pending) this._pendingPipelineKeys.delete(rec.key);
    const groups = [];
    let group = [];
    let keys = new Set();
    const pushGroup = () => {
      if (group.length) groups.push(group);
      group = [];
      keys = new Set();
    };
    for (const rec of pending) {
      if (keys.has(rec.key)) pushGroup();
      group.push(rec);
      keys.add(rec.key);
    }
    pushGroup();

    for (const records of groups) {
      const canBatch = records.length > 1
        && this._pg
        && typeof this._pg.transaction === 'function';
      if (!canBatch) {
        for (const rec of records) {
          this._track(() => this._secondaryWrite(rec.ctx, rec.args, rec.opts), {
            key: rec.key,
            label: `${rec.ctx.name}:write`,
            metricCtx: rec.ctx,
            lane: 'write',
          });
        }
        continue;
      }
      this._track(() => this._secondaryWriteBatch(records), {
        keys: records.map((rec) => rec.key),
        label: `shadow-pipeline:${records.length}`,
        metricCtx: records[0].ctx,
        lane: 'write',
      });
    }
  }

  async _secondaryWriteBatch(records) {
    const start = monotonicNow();
    try {
      const ops = records.map((rec) => ({
        name: rec.ctx.name,
        args: rec.args,
      }));
      const batchResult = typeof this._pg.pipeline === 'function'
        ? await this._pg.pipeline(ops)
        : { mode: 'transaction', results: await this._pg.transaction(ops) };
      const ms = elapsedMs(start);
      const perWriteMs = ms / records.length;
      this.stats.pipelineFlushes += 1;
      this.stats.pipelineWrites += records.length;
      const modeStat = batchResult && batchResult.mode === 'libpq'
        ? 'nativePipelineFlushes'
        : 'transactionPipelineFlushes';
      this.stats[modeStat] += 1;
      this._queueStat(records[0].ctx, 'pipelineFlushes', 1);
      this._queueStat(records[0].ctx, 'pipelineWrites', records.length);
      this._queueStat(records[0].ctx, modeStat, 1);
      for (const rec of records) {
        await this._primaryMetric(rec.ctx, 'primary_write', rec.opts);
        await this._metric(rec.ctx, 'pg_handler', perWriteMs);
        await this._metric(rec.ctx, 'secondary_write', perWriteMs);
        this._clearStaleKey(rec.key);
      }
    } catch (error) {
      this.stats.pipelineFallbacks += 1;
      this._queueStat(records[0].ctx, 'pipelineFallbacks', 1);
      await this._metric(records[0].ctx, 'pg_batch', elapsedMs(start), { error: true });
      // The batch transaction rolled back atomically. Retry each write through
      // the normal fail-open path so one invalid operation cannot lose siblings.
      for (const rec of records) {
        await this._secondaryWrite(rec.ctx, rec.args, rec.opts);
      }
    }
  }

  async _handleSessionRowsBaseBehind(ctx, args, error, outboxId = null) {
    const sessionId = String(args && args[0] || '').trim();
    if (!sessionId) return false;
    const repairStart = monotonicNow();
    try {
      const report = await this._repairSessionMessageRows(sessionId, error);
      await this._metric(ctx, 'session_row_repair', elapsedMs(repairStart), { count: 1 });
      if (report && report.repaired) await this._bump(ctx, 'sessionRowRepairs');
      if (!report || !report.repaired) {
        await this._log(ctx, {
          kind: 'session-row-repair',
          argsHash: this._hashArgs(args),
          sessionId,
          have: error && error.have,
          want: error && error.want,
          reason: (report && report.reason) || (error && error.reason),
          repaired: false,
          skipped: !!(report && report.skipped),
        });
        return false;
      }
      if (outboxId) {
        const markStart = monotonicNow();
        await this._outboxDone(outboxId);
        await this._metric(ctx, 'outbox_mark', elapsedMs(markStart));
      }
      this._clearStaleKey(identityKey(ctx, args || []));
      await this._log(ctx, {
        kind: 'session-row-repair',
        argsHash: this._hashArgs(args),
        sessionId,
        have: error && error.have,
        want: error && error.want,
        reason: error && error.reason,
        repaired: !!(report && report.repaired),
        skipped: !!(report && report.skipped),
      });
      return true;
    } catch (repairError) {
      await this._metric(ctx, 'session_row_repair', elapsedMs(repairStart), { error: true });
      await this._bump(ctx, 'sessionRowRepairErrors');
      if (outboxId) {
        const markStart = monotonicNow();
        await this._outboxError(outboxId, repairError);
        await this._metric(ctx, 'outbox_mark', elapsedMs(markStart));
        this._scheduleOutboxReplay(true);
      }
      this._stampStaleKey(identityKey(ctx, args || []), repairError);
      await this._log(ctx, {
        kind: 'write-error',
        argsHash: this._hashArgs(args),
        phase: 'session-row-repair',
        error: repairError && repairError.message ? repairError.message : String(repairError),
      });
      return true;
    }
  }

  async _repairSessionMessageRows(sessionId, cause = null) {
    const id = String(sessionId || '').trim();
    if (!id) return { skipped: true, reason: 'missing-session-id' };
    const provider = this._repairProvider;
    const readRows = provider && (
      typeof provider.getSessionMessageRows === 'function'
        ? provider.getSessionMessageRows.bind(provider)
        : (typeof provider === 'function' ? provider : null)
    );
    // A provider-less tap (e.g. Memda's tap, or any ephemeral
    // process's tap) cannot repair session_message_rows — skip rather than
    // throw, so the row is released untouched (no attempts++) for a capable
    // tap to claim instead of dying in a way that (pre-fix) marked it 'error'
    // with no terminal cap and immediately rescheduled a replay.
    if (!readRows) return { skipped: true, reason: 'no-repair-provider' };

    const now = Date.now();
    const existing = this._sessionRepairState.get(id);
    if (existing && existing.promise) return existing.promise;
    if (existing && existing.until && existing.until > now) {
      return { skipped: true, reason: 'cooldown', until: existing.until };
    }

    const promise = (async () => {
      const rows = await Promise.resolve().then(() => readRows(id, { cause }));
      const messages = Array.isArray(rows) ? rows : [];
      const repairCtx = opContext('replaceSessionMessageRows');
      await this._pg.run(repairCtx, id, messages);
      return { repaired: true, rows: messages.length };
    })();
    const state = { promise, until: now + this._sessionRepairCooldownMs };
    this._sessionRepairState.set(id, state);
    promise.then(() => {
      const cur = this._sessionRepairState.get(id);
      if (cur === state) {
        this._sessionRepairState.set(id, { until: state.until });
      }
    }, () => {
      const cur = this._sessionRepairState.get(id);
      if (cur === state) this._sessionRepairState.delete(id);
    });
    return promise;
  }

  async _compareRead(ctx, args, primaryResult, opts = {}) {
    let secondaryResult;
    const secondaryStart = monotonicNow();
    try {
      secondaryResult = this._compareSelf ? jsonControlClone(primaryResult) : await this._pg.run(ctx, ...args);
      const ms = elapsedMs(secondaryStart);
      await this._primaryMetric(ctx, 'primary_read', opts);
      await this._metric(ctx, 'secondary_read', ms);
      await this._bump(ctx, 'compares');
    } catch (e) {
      const ms = elapsedMs(secondaryStart);
      await this._primaryMetric(ctx, 'primary_read', opts);
      await this._metric(ctx, 'secondary_read', ms, { error: true });
      this._disableOpForPermanentSchemaError(ctx, e);
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: this._hashArgs(args), error: e.message });
      return;
    }

    const compareStart = monotonicNow();
    try {
      const verdict = this._compare(ctx.equality, primaryResult, secondaryResult, { idKey: ctx.idKey, detailMode: this._parityDetailMode });
      await this._metric(ctx, 'compare', elapsedMs(compareStart));
      if (!verdict.ok) {
        await this._bump(ctx, 'transientMismatches');
        this._scheduleReadRecheck(ctx, args, primaryResult, verdict, opts);
      }
    } catch (e) {
      await this._metric(ctx, 'compare', elapsedMs(compareStart), { error: true });
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: this._hashArgs(args), error: e.message });
    }
  }

  _scheduleReadRecheck(ctx, args, primaryResult, firstVerdict, opts = {}) {
    const key = opts.key || identityKey(ctx, args || []);
    let lastVerdict = firstVerdict;
    const startedAt = Date.now();
    const maxWallMs = Math.max(this._recheckMs, 5000);
    const pending = new Promise((resolve, reject) => {
      const scheduleAttempt = (attempt) => {
        const timer = setTimeout(() => {
          this._readExecutor.chainAfterKey(key, () => this._readRecheckAttempt(ctx, args, primaryResult), {
            key,
            label: `${ctx.name}:recheck`,
            metricCtx: ctx,
            lane: 'read',
          }).then((outcome) => {
            if (!outcome) {
              resolve(null);
              return;
            }
            if (outcome.verdict) lastVerdict = outcome.verdict;
            if (attempt >= this._recheckAttempts || Date.now() - startedAt >= maxWallMs) {
              resolve({ verdict: lastVerdict });
              return;
            }
            scheduleAttempt(attempt + 1);
          }, reject);
        }, this._recheckMs);
        if (typeof timer.unref === 'function') timer.unref();
      };
      scheduleAttempt(1);
    }).then(async (persistent) => {
      if (!persistent) return;
      if (this._isStaleKey(key)) {
        await this._bump(ctx, 'staleKeyMismatches');
        return;
      }
      if (this._writeAfter(key, opts.snapshotAt || startedAt)) {
        await this._bump(ctx, 'hotKeyMismatches');
        return;
      }
      const finalVerdict = persistent.verdict || firstVerdict;
      await this._bump(ctx, 'mismatches');
      await this._logDivergence(ctx, args, finalVerdict, opts);
    }).catch(async (e) => {
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: this._hashArgs(args), error: e && e.message ? e.message : String(e), phase: 'recheck' });
    });
    this._pendingRechecks.add(pending);
    pending.finally(() => this._pendingRechecks.delete(pending)).catch(() => { /* expected: derived recheck-cleanup tail — it re-raises only a rejection of `pending`'s own .catch handler above (read-error already bumped into stats.readErrors); `pending` itself is returned to the caller */ });
    return pending;
  }

  async _readRecheckAttempt(ctx, args, primaryResult) {
    let secondaryResult;
    const secondaryStart = monotonicNow();
    try {
      secondaryResult = this._compareSelf ? jsonControlClone(primaryResult) : await this._pg.run(ctx, ...args);
      await this._metric(ctx, 'secondary_read_recheck', elapsedMs(secondaryStart));
    } catch (e) {
      await this._metric(ctx, 'secondary_read_recheck', elapsedMs(secondaryStart), { error: true });
      this._disableOpForPermanentSchemaError(ctx, e);
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: this._hashArgs(args), error: e.message, phase: 'recheck' });
      return { verdict: null };
    }

    const compareStart = monotonicNow();
    try {
      const verdict = this._compare(ctx.equality, primaryResult, secondaryResult, { idKey: ctx.idKey, detailMode: this._parityDetailMode });
      await this._metric(ctx, 'compare_recheck', elapsedMs(compareStart));
      return verdict.ok ? null : { verdict };
    } catch (e) {
      await this._metric(ctx, 'compare_recheck', elapsedMs(compareStart), { error: true });
      await this._bump(ctx, 'readErrors');
      await this._log(ctx, { kind: 'read-error', argsHash: this._hashArgs(args), error: e.message, phase: 'recheck' });
      return { verdict: null };
    }
  }

  _shouldLogDivergence(ctx, args, opts = {}) {
    if (!this._divergenceLogRateLimitMs) return true;
    const key = `${ctx && ctx.name}:${opts.key || identityKey(ctx, args) || this._hashArgs(args) || 'unknown'}`;
    const now = Date.now();
    const last = this._lastDivergenceLogAt.get(key) || 0;
    if (now - last < this._divergenceLogRateLimitMs) return false;
    this._lastDivergenceLogAt.set(key, now);
    if (this._lastDivergenceLogAt.size > 10000) {
      for (const [k, ts] of this._lastDivergenceLogAt) {
        if (now - ts > this._divergenceLogRateLimitMs) this._lastDivergenceLogAt.delete(k);
      }
    }
    return true;
  }

  async _logDivergence(ctx, args, verdict, opts = {}) {
    if (!this._shouldLogDivergence(ctx, args, opts)) return;
    await this._log(ctx, {
      kind: 'read-divergence',
      argsHash: this._hashArgs(args),
      reason: verdict.reason || 'values differ',
      overlap: verdict.overlap,
      diff: verdict.diff,
      rechecked: true,
    });
  }

  async _log(ctx, detail) {
    if (!this._parity || typeof this._parity.log !== 'function') return;
    try { await this._parity.log(ctx, detail); } catch (e) { this._reportError?.('parity-log', e, { kind: detail && detail.kind, op: ctx && ctx.name }); }
  }

  async _coverage(ctx, detail) {
    if (!this._parity || typeof this._parity.recordCoverage !== 'function') return;
    try {
      await this._parity.recordCoverage(ctx, {
        source: 'direct',
        implemented: true,
        shadowed: detail && detail.shadowed !== false,
      });
    } catch (e) { this._reportError?.('parity-coverage', e, { op: ctx && ctx.name }); }
  }

  _trackCoverage(ctx) {
    const key = ctx && ctx.name;
    if (!key || this._coveredOps.has(key)) return;
    this._coveredOps.add(key);
    this._track(() => this._coverage(ctx, { shadowed: true }), {
      key: `coverage:${key}`,
      label: `${key}:coverage`,
      metricCtx: ctx,
      lane: 'meta',
    });
  }

  async _outbox(ctx, args, opts = {}) {
    if (!this._parity || typeof this._parity.enqueueOutbox !== 'function') return null;
    try {
      return await this._parity.enqueueOutbox(ctx, args, {
        compactArgs: true,
        maxArgsBytes: this._outboxMaxBytes,
        ...opts,
      });
    } catch { return null; }
  }

  async _outboxDone(id) {
    if (!id || !this._parity) return;
    if (typeof this._parity.deleteOutbox === 'function') {
      try { await this._parity.deleteOutbox(id); return; } catch { /* expected: deleteOutbox of a completed shadow row — a failed delete (PG unreachable, row already reclaimed) falls through to markOutbox('done') below, which reports its own failure */ }
    }
    if (typeof this._parity.markOutbox !== 'function') return;
    try { await this._parity.markOutbox(id, 'done'); } catch (e) { this._reportError?.('outbox-mark', e, { operation: 'mark-done', id }); }
  }

  async _outboxError(id, e) {
    if (!id || !this._parity || typeof this._parity.markOutbox !== 'function') return;
    try { await this._parity.markOutbox(id, 'error', { error: e && e.message }); } catch (markError) { this._reportError?.('outbox-mark', markError, { operation: 'mark-error', id }); }
  }

  _bump(ctx, field, count = 1) {
    this.stats[field] = (this.stats[field] || 0) + count;
    this._queueStat(ctx, field, count);
    return Promise.resolve();
  }

  async _record(ctx, field, count) {
    if (!this._parity || typeof this._parity.record !== 'function') return;
    await this._parity.record(ctx, field, count, { source: 'direct' });
  }

  async _primaryMetric(ctx, phase, opts = {}) {
    const ms = opts && opts.primaryMs;
    if (ms == null) return;
    if (!Number.isFinite(Number(ms))) return;
    await this._metric(ctx, phase, Number(ms));
  }

  _queueStat(ctx, field, count) {
    if (!ctx || !field || !count) return;
    const key = `direct:${ctx.name}:${field}`;
    const pending = this._pendingStats.get(key);
    if (pending) pending.count += count;
    else this._pendingStats.set(key, { ctx, field, count, source: 'direct' });
    this._scheduleStatFlush();
  }

  _scheduleStatFlush() {
    if (this._closing || this._statFlushTimer) return;
    const flush = () => {
      this._statFlushTimer = null;
      this._flushPendingStats().catch((error) => {
        this._reportError?.('stat-flush', error);
      });
    };
    this._statFlushTimer = setTimeout(flush, this._statFlushMs);
    if (typeof this._statFlushTimer.unref === 'function') this._statFlushTimer.unref();
  }

  async _flushPendingStats() {
    if (this._statFlushInFlight) {
      this._scheduleStatFlush();
      return;
    }
    if (this._statFlushTimer) {
      clearTimeout(this._statFlushTimer);
      this._statFlushTimer = null;
    }
    const records = [...this._pendingStats.values()];
    this._pendingStats.clear();
    if (!records.length) return;
    this._statFlushInFlight = true;
    try {
      if (this._parity && typeof this._parity.recordStats === 'function') {
        await this._parity.recordStats(records);
      } else {
        for (const rec of records) {
          await this._record(rec.ctx, rec.field, rec.count);
        }
      }
    } catch (error) {
      for (const rec of records) this._queueStat(rec.ctx, rec.field, rec.count);
      this._reportError?.('stat-flush', error);
    } finally {
      this._statFlushInFlight = false;
      if (this._pendingStats.size) this._scheduleStatFlush();
    }
  }

  _queueMetric(ctx, metric) {
    const rec = normalizeMetric(ctx, metric);
    if (!rec) return;
    const key = [
      rec.bucketTs.toISOString(),
      rec.source,
      rec.op,
      rec.phase,
    ].join('\t');
    const pending = this._pendingMetrics.get(key);
    if (pending) {
      const cur = pending.metric;
      cur.count += rec.count;
      cur.errorCount += rec.errorCount;
      cur.totalMs += rec.totalMs;
      cur.maxMs = Math.max(cur.maxMs, rec.maxMs);
      cur.pendingSum += rec.pendingSum;
      cur.maxPending = Math.max(cur.maxPending, rec.maxPending);
      if (!cur.kind && rec.kind) cur.kind = rec.kind;
      if (!cur.equality && rec.equality) cur.equality = rec.equality;
      cur.instanceId = rec.instanceId;
      cur.processPid = rec.processPid;
    } else {
      if (this._pendingMetrics.size >= this._metricMaxPendingBuckets) {
        const oldest = this._pendingMetrics.keys().next().value;
        if (oldest) {
          this._pendingMetrics.delete(oldest);
          this.stats.metricDrops += 1;
        }
      }
      this._pendingMetrics.set(key, { ctx, metric: { ...rec } });
    }
    this._scheduleMetricFlush();
  }

  _scheduleMetricFlush() {
    if (this._closing || this._metricFlushTimer) return;
    const flush = () => {
      this._metricFlushTimer = null;
      this._flushPendingMetrics().catch((error) => {
        this._reportError?.('metric-flush', error);
      });
    };
    this._metricFlushTimer = setTimeout(flush, this._metricFlushMs);
    if (typeof this._metricFlushTimer.unref === 'function') this._metricFlushTimer.unref();
  }

  async _flushPendingMetrics() {
    if (this._metricFlushInFlight) {
      this._scheduleMetricFlush();
      return;
    }
    if (this._metricFlushTimer) {
      clearTimeout(this._metricFlushTimer);
      this._metricFlushTimer = null;
    }
    if (!this._parity) return;
    const records = [...this._pendingMetrics.values()];
    this._pendingMetrics.clear();
    if (!records.length) return;
    const start = monotonicNow();
    this._metricFlushInFlight = true;
    try {
      if (typeof this._parity.recordMetrics === 'function') {
        await this._parity.recordMetrics(records);
        const ms = elapsedMs(start);
        if (records.some((rec) => rec && rec.ctx && rec.ctx.name !== METRICS_METRIC_CTX.name)) {
          this._queueMetric(METRICS_METRIC_CTX, {
            source: 'direct',
            phase: 'metric_write',
            ms,
            pending: this._executorDepth(),
          });
        }
        return;
      }
      if (typeof this._parity.recordMetric !== 'function') return;
      for (const rec of records) {
        const count = Math.max(1, Number(rec.metric.count) || 1);
        await this._parity.recordMetric(rec.ctx, {
          ...rec.metric,
          ms: rec.metric.totalMs / count,
        });
      }
    } catch (error) {
      for (const rec of records) this._queueMetric(rec.ctx, rec.metric);
      this._reportError?.('metric-flush', error);
    } finally {
      this._metricFlushInFlight = false;
      if (this._pendingMetrics.size) this._scheduleMetricFlush();
    }
  }

  _queueCoalescedWrite(ctx, args, key, opts = {}) {
    const mapKey = `${ctx.name}:${key}`;
    const existing = this._coalescedWrites.get(mapKey);
    if (existing) {
      existing.args = args || [];
      existing.opts = opts || {};
      this.stats.coalescedWrites += 1;
      return;
    }
    const rec = { ctx, args: args || [], key, opts: opts || {}, timer: null };
    const flush = () => {
      rec.timer = null;
      this._flushCoalescedWrite(mapKey);
    };
    rec.timer = setTimeout(flush, this._writeCoalesceMs);
    if (typeof rec.timer.unref === 'function') rec.timer.unref();
    this._coalescedWrites.set(mapKey, rec);
    this._pendingCoalescedKeys.add(key);
  }

  _flushCoalescedWrite(mapKey) {
    const rec = this._coalescedWrites.get(mapKey);
    if (!rec) return Promise.resolve();
    if (rec.timer) clearTimeout(rec.timer);
    this._coalescedWrites.delete(mapKey);
    this._pendingCoalescedKeys.delete(rec.key);
    return this._track(() => this._secondaryWrite(rec.ctx, rec.args, rec.opts), {
      key: rec.key,
      label: `${rec.ctx.name}:write`,
      metricCtx: rec.ctx,
      lane: 'write',
    });
  }

  async _flushCoalescedWrites() {
    const flushes = [...this._coalescedWrites.keys()].map((key) => this._flushCoalescedWrite(key));
    await Promise.allSettled(flushes);
  }

  async _metric(ctx, phase, ms, opts = {}) {
    if (!this._parity || (typeof this._parity.recordMetric !== 'function' && typeof this._parity.recordMetrics !== 'function')) return;
    try {
      this._queueMetric(ctx, {
        source: 'direct',
        phase,
        ms,
        error: opts.error === true,
        count: opts.count || 1,
        pending: this._executorDepth(),
      });
    } catch { /* expected: in-memory metric enqueue — normalizeMetric throws only on a malformed ctx/phase; the op's own result and its stats counters are unaffected, and the parity metrics row is simply not aggregated */ }
  }

  _executorMetricCtx(opts = {}) {
    if (opts.metricCtx && opts.metricCtx.name) return opts.metricCtx;
    const label = opts.label ? String(opts.label) : '';
    const name = label.split(':')[0] || 'shadow_executor';
    return opContext(name);
  }

  _recordExecutorMetric(phase, _error, opts = {}, rec = {}) {
    if (!this._parity || (typeof this._parity.recordMetric !== 'function' && typeof this._parity.recordMetrics !== 'function')) return;
    try {
      const durationMs = Number(rec && rec.durationMs);
      const timeoutMs = Number(rec && rec.timeoutMs);
      const ms = Number.isFinite(durationMs) ? durationMs : (Number.isFinite(timeoutMs) ? timeoutMs : 0);
      const depthValue = rec && rec.depth == null ? this._executorDepth() : rec && rec.depth;
      const depth = Math.max(0, Math.trunc(Number(depthValue) || 0));
      this._queueMetric(this._executorMetricCtx(opts), {
        source: 'direct',
        phase,
        ms,
        error: true,
        count: 1,
        pending: depth,
        maxPending: depth,
      });
    } catch { /* expected: in-memory executor metric enqueue — normalizeMetric throws only on a malformed ctx/phase; the executor's onError already warned once via warnOnce('task-error') and counted stats.failed */ }
  }

  _stampWriteKey(key) {
    if (!key) return;
    const now = Date.now();
    this._lastWriteAt.set(key, now);
    if (this._lastWriteAt.size > 10000) {
      const cutoff = now - 10 * 60 * 1000;
      for (const [k, ts] of this._lastWriteAt) {
        if (ts < cutoff) this._lastWriteAt.delete(k);
      }
    }
  }
// @a4-epilogue-begin
}, {
  proto: [
    'recordRead', 'recordWrite', 'drain', 'close', 'replayOutbox', 'snapshotStats', '_executorSnapshot',
    '_ctxFor', '_ensure', '_secondaryWrite', '_queuePipelineWrite', '_flushPipelineWrites',
    '_secondaryWriteBatch', '_handleSessionRowsBaseBehind', '_repairSessionMessageRows', '_compareRead',
    '_scheduleReadRecheck', '_readRecheckAttempt', '_shouldLogDivergence', '_logDivergence', '_log',
    '_coverage', '_trackCoverage', '_outbox', '_outboxDone', '_outboxError', '_bump', '_record',
    '_primaryMetric', '_queueStat', '_scheduleStatFlush', '_flushPendingStats', '_queueMetric',
    '_scheduleMetricFlush', '_flushPendingMetrics', '_queueCoalescedWrite', '_flushCoalescedWrite',
    '_flushCoalescedWrites', '_metric', '_executorMetricCtx', '_recordExecutorMetric', '_stampWriteKey',
  ],
  static: [],
  after: { proto: [
    '_stampStaleKey', '_clearStaleKey', '_isOpDisabled', '_disableOpForPermanentSchemaError', '_isStaleKey',
    '_writeAfter', '_scheduleOutboxReplay', '_replayOutboxOnce', '_idleSessionRowRepairSweep',
    '_repairDeadAppendOutboxRows', '_scheduleOutboxPrune', '_pruneOutboxOnce', '_sample', '_executorFor',
    '_executorDepth', '_track',
  ], static: [] },
});
}; // @a4-epilogue-end
