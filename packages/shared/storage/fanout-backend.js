'use strict';

const { StorageBackend } = require('./contract');
const { compare } = require('./compare');
const { ShadowExecutor } = require('./shadow-executor');
const { orderingKey, hashArgs } = require('./shadow-backend');
const { OperationLedger, makeLedgerRecord } = require('./operation-ledger');

function monotonicNow() {
  return process.hrtime.bigint();
}

function elapsedMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function normalizeEngine(name) {
  if (name === 'postgres') return 'pg';
  return name === 'pg' ? 'pg' : 'sqlite';
}

function otherEngine(name) {
  return normalizeEngine(name) === 'pg' ? 'sqlite' : 'pg';
}

function sample(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return false;
  if (n >= 1) return true;
  if (n <= 0) return false;
  return Math.random() < n;
}

/*
 * FanoutStorageBackend is the single access point for concurrent SQLite/PG
 * shadowing. It can start both engines in the same call, return the configured
 * authority result, and classify split outcomes in an operation ledger.
 *
 * It deliberately does not implement PG staging. Direct parallel PG writes must
 * stay behind explicit fanout flags until every promoted read is gated by ledger
 * health, because PG can otherwise contain writes SQLite rejected.
 */
class FanoutStorageBackend extends StorageBackend {
  constructor({
    sqlite,
    pg,
    responseAuthority = 'sqlite',
    startMode = 'after-authority',
    pgVisibility = 'direct',
    sampleRate = 0.05,
    executorOptions = {},
    ledger = null,
    ledgerRequired = false,
    parity = null,
    compareFn = compare,
    awaitSecondary = false,
    logger = console,
  } = {}) {
    super();
    if (!sqlite || !pg) throw new Error('FanoutStorageBackend requires both sqlite and pg backends');
    this.sqlite = sqlite;
    this.pg = pg;
    this.responseAuthority = normalizeEngine(responseAuthority);
    this.startMode = startMode === 'parallel' ? 'parallel' : 'after-authority';
    this.pgVisibility = pgVisibility || 'direct';
    this.sampleRate = Number.isFinite(Number(sampleRate)) ? Number(sampleRate) : 0.05;
    this.ledger = ledger || new OperationLedger();
    this.ledgerRequired = ledgerRequired === true;
    this.parity = parity;
    this.compare = compareFn;
    this.awaitSecondary = awaitSecondary === true;
    this.logger = logger || { warn() {} };
    this._warned = new Set();
    this._ledgerPending = new Set();
    const providedOnDrop = executorOptions && executorOptions.onDrop;
    const providedOnError = executorOptions && executorOptions.onError;
    this._executor = new ShadowExecutor({
      ...(executorOptions || {}),
      onDrop: (rec, taskOpts) => {
        this._warnOnce('drop', `[storage] fanout queue dropped ${rec.label || 'task'} after reaching max pending`);
        this._recordExecutorMetric('executor_drop', taskOpts, rec);
        if (typeof providedOnDrop === 'function') providedOnDrop(rec, taskOpts);
      },
      onError: (e, taskOpts, rec) => {
        this._warnOnce('error', `[storage] fanout task failed: ${e && e.message ? e.message : e}`);
        const phase = e && e.code === 'SHADOW_TASK_TIMEOUT' ? 'executor_timeout' : 'executor_error';
        this._recordExecutorMetric(phase, taskOpts, rec);
        if (typeof providedOnError === 'function') providedOnError(e, taskOpts, rec);
      },
    });
  }

  get secondaryDepth() {
    return this._executor.depth;
  }

  async health() {
    const [sqlite, pg] = await Promise.allSettled([this.sqlite.health(), this.pg.health()]);
    return {
      ok: sqlite.status === 'fulfilled' && pg.status === 'fulfilled',
      engine: 'fanout',
      authority: this.responseAuthority,
      sqlite: sqlite.status === 'fulfilled' ? sqlite.value : { ok: false, error: sqlite.reason && sqlite.reason.message },
      pg: pg.status === 'fulfilled' ? pg.value : { ok: false, error: pg.reason && pg.reason.message },
    };
  }

  async close() {
    await this.drain({ timeoutMs: 5000 });
    await Promise.allSettled([
      this.sqlite && typeof this.sqlite.close === 'function' ? this.sqlite.close() : null,
      this.pg && typeof this.pg.close === 'function' ? this.pg.close() : null,
      this.parity && typeof this.parity.close === 'function' ? this.parity.close() : null,
    ]);
  }

  async drain(opts = {}) {
    await this._executor.drain(opts);
    while (this._ledgerPending.size) {
      await Promise.allSettled([...this._ledgerPending]);
    }
  }

  async run(ctx, ...args) {
    const kind = ctx && ctx.kind === 'read' ? 'read' : 'write';
    if (kind === 'read') return this._read(ctx, args);
    return this._write(ctx, args);
  }

  async transaction(ops) {
    const ctx = { name: 'transaction', kind: 'write', equality: 'exact' };
    const aggregateKey = 'transaction';
    const rec = this._begin(ctx, [ops], { aggregateKey, transaction: true });
    if (this.ledgerRequired) await rec._ledgerReady;
    const authority = this.responseAuthority;
    const secondary = otherEngine(authority);

    if (this.startMode === 'parallel') {
      const secondaryPromise = this._scheduleEngine(rec, secondary, ctx, [ops], { transaction: true, key: aggregateKey });
      const authorityPromise = this._runEngine(rec, authority, ctx, [ops], { transaction: true });
      return this._returnAuthorityAndSettle(rec, authorityPromise, secondaryPromise);
    }

    try {
      const result = await this._runEngine(rec, authority, ctx, [ops], { transaction: true });
      const secondaryPromise = this._scheduleEngine(rec, secondary, ctx, [ops], { transaction: true, key: aggregateKey });
      if (this.awaitSecondary) {
        await secondaryPromise;
        await this._flushRecord(rec);
      }
      else this._settle(rec, secondaryPromise);
      return result;
    } catch (e) {
      const bookkeeping = this._queueBookkeeping(rec, async () => {
        await this._markEngine(rec, secondary, { status: 'skipped', error: null });
        await this._complete(rec, { authorityError: true });
      });
      if (this.ledgerRequired) await bookkeeping;
      throw e;
    }
  }

  async _read(ctx, args) {
    const compareRead = sample(this.sampleRate);
    const authority = this.responseAuthority;
    const secondary = otherEngine(authority);
    const aggregateKey = orderingKey(ctx, args);
    const rec = this._begin(ctx, args, { aggregateKey });
    if (this.ledgerRequired) await rec._ledgerReady;

    if (!compareRead) {
      try {
        const result = await this._runEngine(rec, authority, ctx, args);
        const bookkeeping = this._queueBookkeeping(rec, async () => {
          await this._markEngine(rec, secondary, { status: 'skipped', error: null });
          await this._complete(rec, { sampled: false });
        });
        if (this.awaitSecondary || this.ledgerRequired) await bookkeeping;
        return result;
      } catch (e) {
        const bookkeeping = this._queueBookkeeping(rec, async () => {
          await this._markEngine(rec, secondary, { status: 'skipped', error: null });
          await this._complete(rec, { sampled: false, authorityError: true });
        });
        if (this.ledgerRequired) await bookkeeping;
        throw e;
      }
    }

    const secondaryPromise = this.startMode === 'parallel'
      ? this._scheduleEngine(rec, secondary, ctx, args, { key: aggregateKey })
      : null;
    const authorityPromise = this._runEngine(rec, authority, ctx, args);

    try {
      const result = await authorityPromise;
      const comparePromise = this._compareWhenReady(
        rec,
        ctx,
        result,
        secondaryPromise || this._scheduleEngine(rec, secondary, ctx, args, { key: aggregateKey }),
      );
      if (this.awaitSecondary) await comparePromise;
      else this._settle(rec, comparePromise);
      return result;
    } catch (e) {
      if (secondaryPromise) {
        if (this.awaitSecondary) await secondaryPromise.catch(() => { /* expected: secondary engine task — its failure was ledger-marked status:'error' by _runEngine and warned once by the executor onError; the authority error `e` is what the caller receives */ });
        else this._settle(rec, secondaryPromise);
      } else {
        const bookkeeping = this._queueBookkeeping(
          rec,
          () => this._markEngine(rec, secondary, { status: 'skipped', error: null }),
        );
        if (this.ledgerRequired) await bookkeeping;
      }
      const completion = this._queueBookkeeping(
        rec,
        () => this._complete(rec, { authorityError: true }),
      );
      if (this.ledgerRequired) await completion;
      throw e;
    }
  }

  async _write(ctx, args) {
    const authority = this.responseAuthority;
    const secondary = otherEngine(authority);
    const aggregateKey = orderingKey(ctx, args);
    const rec = this._begin(ctx, args, { aggregateKey });
    if (this.ledgerRequired) await rec._ledgerReady;

    if (this.startMode === 'parallel') {
      const secondaryPromise = this._scheduleEngine(rec, secondary, ctx, args, { key: aggregateKey });
      const authorityPromise = this._runEngine(rec, authority, ctx, args);
      return this._returnAuthorityAndSettle(rec, authorityPromise, secondaryPromise);
    }

    try {
      const result = await this._runEngine(rec, authority, ctx, args);
      const secondaryPromise = this._scheduleEngine(rec, secondary, ctx, args, { key: aggregateKey });
      if (this.awaitSecondary) {
        await secondaryPromise;
        await this._flushRecord(rec);
      }
      else this._settle(rec, secondaryPromise);
      return result;
    } catch (e) {
      const bookkeeping = this._queueBookkeeping(rec, async () => {
        await this._markEngine(rec, secondary, { status: 'skipped', error: null });
        await this._complete(rec, { authorityError: true });
      });
      if (this.ledgerRequired) await bookkeeping;
      throw e;
    }
  }

  async _returnAuthorityAndSettle(rec, authorityPromise, secondaryPromise) {
    try {
      const result = await authorityPromise;
      if (this.awaitSecondary) {
        await secondaryPromise;
        await this._flushRecord(rec);
      }
      else this._settle(rec, secondaryPromise);
      return result;
    } catch (e) {
      if (this.awaitSecondary) await secondaryPromise.catch(() => { /* expected: secondary engine task — its failure was ledger-marked status:'error' by _runEngine and warned once by the executor onError; the authority error `e` is what the caller receives */ });
      else this._settle(rec, secondaryPromise);
      const bookkeeping = this._queueBookkeeping(
        rec,
        () => this._complete(rec, { authorityError: true }),
      );
      if (this.ledgerRequired) await bookkeeping;
      throw e;
    }
  }

  async _runEngine(rec, engine, ctx, args, opts = {}) {
    const target = normalizeEngine(engine) === 'pg' ? this.pg : this.sqlite;
    const phase = `${normalizeEngine(engine)}_${ctx && ctx.kind === 'read' ? 'read' : 'write'}`;
    const startedAt = new Date();
    const start = monotonicNow();
    const startedBookkeeping = this._queueBookkeeping(
      rec,
      () => this._markEngine(rec, engine, { status: 'started', startedAt: startedAt.toISOString() }),
    );
    if (this.ledgerRequired) await startedBookkeeping;
    try {
      const result = opts.transaction
        ? await target.transaction(args[0] || [])
        : await target.run(ctx, ...args);
      const ms = elapsedMs(start);
      const finishedBookkeeping = this._queueBookkeeping(rec, async () => {
        await this._markEngine(rec, engine, {
          status: 'ok',
          finishedAt: new Date().toISOString(),
          ms,
          error: null,
        });
        await this._metric(ctx, phase, ms);
        await this._complete(rec);
      });
      if (this.ledgerRequired) await finishedBookkeeping;
      return result;
    } catch (e) {
      const ms = elapsedMs(start);
      const failedBookkeeping = this._queueBookkeeping(rec, async () => {
        await this._markEngine(rec, engine, {
          status: 'error',
          finishedAt: new Date().toISOString(),
          ms,
          error: e,
        });
        await this._metric(ctx, phase, ms, { error: true });
        await this._complete(rec);
      });
      if (this.ledgerRequired) await failedBookkeeping;
      throw e;
    }
  }

  _scheduleEngine(rec, engine, ctx, args, opts = {}) {
    const task = () => this._runEngine(rec, engine, ctx, args, opts);
    return this._executor.schedule(task, {
      key: opts.key,
      label: `${ctx && ctx.name}:${normalizeEngine(engine)}`,
      timeoutMs: opts.timeoutMs,
      metricCtx: ctx,
    });
  }

  async _compareWhenReady(rec, ctx, authorityResult, secondaryPromise) {
    const start = monotonicNow();
    try {
      const secondaryResult = await secondaryPromise;
      const verdict = this.compare(ctx.equality, authorityResult, secondaryResult, { idKey: ctx.idKey });
      const ms = elapsedMs(start);
      const bookkeeping = this._queueBookkeeping(rec, async () => {
        await this._markCompare(rec, {
          status: verdict.ok ? 'match' : 'mismatch',
          ms,
          detail: verdict.ok ? null : {
            reason: verdict.reason || 'values differ',
            overlap: verdict.overlap,
            argsHash: rec.argsHash,
          },
        });
        await this._metric(ctx, 'compare', ms, { error: verdict.ok !== true });
        if (!verdict.ok && this.parity && typeof this.parity.log === 'function') {
          await this.parity.log(ctx, {
            kind: 'read-divergence',
            argsHash: rec.argsHash,
            reason: verdict.reason || 'values differ',
            overlap: verdict.overlap,
          });
        }
        await this._complete(rec);
      });
      if (this.awaitSecondary) await bookkeeping;
    } catch (e) {
      const ms = elapsedMs(start);
      const bookkeeping = this._queueBookkeeping(rec, async () => {
        await this._markCompare(rec, { status: 'error', ms, error: e });
        await this._metric(ctx, 'compare', ms, { error: true });
        await this._complete(rec);
      });
      if (this.awaitSecondary) await bookkeeping;
    }
  }

  _begin(ctx, args, opts = {}) {
    const input = {
      ctx,
      args,
      aggregateKey: opts.aggregateKey,
      transaction: opts.transaction === true,
      authority: this.responseAuthority,
      startMode: this.startMode,
      visibility: this.pgVisibility,
    };
    const rec = makeLedgerRecord({ ...input, args: [], argsHash: 'pending' });
    const ready = Promise.resolve().then(async () => {
      const argsHash = hashArgs(args);
      rec.argsHash = argsHash;
      return this.ledger.begin({ ...input, id: rec.id, argsHash });
    }).catch((e) => {
      this._warnOnce(
        this.ledgerRequired ? 'ledger-required-begin' : 'ledger-begin',
        `[storage] fanout ledger begin failed${this.ledgerRequired ? ' (required)' : ''}: ${e.message}`,
      );
      if (this.ledgerRequired) throw e;
      return null;
    });
    Object.defineProperties(rec, {
      _ledgerReady: { value: ready, writable: true, enumerable: false },
      _ledgerTail: { value: ready, writable: true, enumerable: false },
    });
    this._trackLedger(ready);
    return rec;
  }

  async _markEngine(rec, engine, patch) {
    if (!rec || !rec.id || !this.ledger || typeof this.ledger.markEngine !== 'function') return null;
    try {
      return await this.ledger.markEngine(rec.id, engine, patch);
    } catch (e) {
      if (this.ledgerRequired) throw e;
      this._warnOnce('ledger-engine', `[storage] fanout ledger engine mark failed: ${e.message}`);
      return null;
    }
  }

  async _markCompare(rec, patch) {
    if (!rec || !rec.id || !this.ledger || typeof this.ledger.markCompare !== 'function') return null;
    try {
      return await this.ledger.markCompare(rec.id, patch);
    } catch (e) {
      if (this.ledgerRequired) throw e;
      this._warnOnce('ledger-compare', `[storage] fanout ledger compare mark failed: ${e.message}`);
      return null;
    }
  }

  async _complete(rec, detail = {}) {
    if (!rec || !rec.id || !this.ledger || typeof this.ledger.complete !== 'function') return null;
    try {
      return await this.ledger.complete(rec.id, detail);
    } catch (e) {
      if (this.ledgerRequired) throw e;
      this._warnOnce('ledger-complete', `[storage] fanout ledger complete failed: ${e.message}`);
      return null;
    }
  }

  async _metric(ctx, phase, ms, opts = {}) {
    if (!this.parity || typeof this.parity.recordMetric !== 'function') return null;
    try {
      return await this.parity.recordMetric(ctx, {
        source: 'fanout',
        phase,
        ms,
        error: opts.error === true,
        pending: this._executor.depth,
      });
    } catch {
      return null;
    }
  }

  _executorMetricCtx(opts = {}) {
    if (opts.metricCtx && opts.metricCtx.name) return opts.metricCtx;
    const label = opts.label ? String(opts.label) : '';
    const name = label.split(':')[0] || 'fanout_executor';
    return { name, kind: 'write', equality: 'exact' };
  }

  _recordExecutorMetric(phase, opts = {}, rec = {}) {
    if (!this.parity || typeof this.parity.recordMetric !== 'function') return;
    try {
      const durationMs = Number(rec && rec.durationMs);
      const timeoutMs = Number(rec && rec.timeoutMs);
      const ms = Number.isFinite(durationMs) ? durationMs : (Number.isFinite(timeoutMs) ? timeoutMs : 0);
      const depthValue = rec && rec.depth == null ? this._executor.depth : rec && rec.depth;
      const depth = Math.max(0, Math.trunc(Number(depthValue) || 0));
      Promise.resolve(this.parity.recordMetric(this._executorMetricCtx(opts), {
        source: 'fanout',
        phase,
        ms,
        error: true,
        count: 1,
        pending: depth,
        maxPending: depth,
      })).catch((e) => {
        this._warnOnce('executor-metric', `[storage] fanout executor metric write failed: ${e && e.message ? e.message : e}`);
      });
    } catch (e) {
      this._warnOnce('executor-metric', `[storage] fanout executor metric record failed: ${e && e.message ? e.message : e}`);
    }
  }

  _settle(rec, promise) {
    Promise.resolve(promise)
      .catch(() => { /* expected: detached secondary/compare promise — a secondary failure is ledger-marked by _runEngine and warned by the executor onError, and _compareWhenReady catches its own errors into a compare 'error' mark; the authority result was already returned */ });
  }

  _trackLedger(promise) {
    this._ledgerPending.add(promise);
    void promise.then(
      () => this._ledgerPending.delete(promise),
      () => this._ledgerPending.delete(promise),
    );
    return promise;
  }

  _queueBookkeeping(rec, task) {
    const previous = rec && rec._ledgerTail
      ? rec._ledgerTail
      : Promise.resolve();
    const next = previous
      .then(() => task())
      .catch((e) => {
        this._warnOnce(
          this.ledgerRequired ? 'ledger-required-bookkeeping' : 'ledger-bookkeeping',
          `[storage] fanout bookkeeping failed${this.ledgerRequired ? ' (required)' : ''}: ${e.message}`,
        );
        if (this.ledgerRequired) throw e;
        return null;
      });
    if (rec) rec._ledgerTail = next;
    return this._trackLedger(next);
  }

  async _flushRecord(rec) {
    if (rec && rec._ledgerTail) await rec._ledgerTail;
  }

  _warnOnce(key, message) {
    if (this._warned.has(key)) return;
    this._warned.add(key);
    try {
      if (this.logger && typeof this.logger.warn === 'function') this.logger.warn(message);
    } catch {
      /* expected: injected logger.warn inside _warnOnce — a throwing logger must not abort the storage request it annotates; the key stays in _warned so the message is not retried */
    }
  }
}

module.exports = { FanoutStorageBackend };
