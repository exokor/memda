'use strict';

const crypto = require('crypto');
const os = require('os');
const { assertSourceIdentity, sqliteFingerprint } = require('./source-guard');

function defaultInstanceId() {
  const host = os.hostname ? os.hostname() : 'unknown-host';
  return `${host}:${process.pid}`;
}

function hashArgs(args) {
  try {
    return crypto.createHash('sha1').update(JSON.stringify(args)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

function metricBucketDate(ts = Date.now()) {
  const n = Number(ts);
  const t = Number.isFinite(n) ? n : Date.now();
  return new Date(Math.floor(t / 60000) * 60000);
}

function metricBucketFrom(value, fallbackTs) {
  if (value instanceof Date) return metricBucketDate(value.getTime());
  if (value != null) {
    const n = Number(value);
    if (Number.isFinite(n)) return metricBucketDate(n);
    const parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return metricBucketDate(parsed);
  }
  return metricBucketDate(fallbackTs);
}

function metricNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

function monotonicNow() {
  return process.hrtime.bigint();
}

function elapsedMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function processIdentity(detail = {}) {
  const instanceId = String(
    detail.instanceId
      || detail.instance_id
      || process.env.STORAGE_SHADOW_INSTANCE_ID
      || defaultInstanceId(),
  ).slice(0, 160);
  const pidRaw = detail.processPid == null ? detail.process_pid : detail.processPid;
  const pid = Number.isFinite(Number(pidRaw)) ? Math.trunc(Number(pidRaw)) : process.pid;
  return {
    instanceId,
    processPid: pid > 0 ? pid : process.pid,
  };
}

function normalizeMetric(ctx, metric = {}) {
  const count = Math.max(0, Math.trunc(Number(metric.count == null ? 1 : metric.count) || 0));
  if (!count) return null;
  const ms = metricNumber(metric.ms == null ? metric.durationMs : metric.ms);
  const totalMs = metricNumber(metric.totalMs == null ? ms * count : metric.totalMs);
  const maxMs = metricNumber(metric.maxMs == null ? ms : metric.maxMs);
  const pending = Math.max(0, Math.trunc(Number(metric.pending) || 0));
  const pendingSum = Math.max(0, Math.trunc(Number(metric.pendingSum == null ? pending * count : metric.pendingSum) || 0));
  const maxPending = Math.max(0, Math.trunc(Number(metric.maxPending == null ? pending : metric.maxPending) || 0));
  const errorCount = Math.max(
    0,
    Math.trunc(Number(metric.errorCount == null ? (metric.error ? 1 : 0) : metric.errorCount) || 0),
  );
  return {
    bucketTs: metricBucketFrom(metric.bucketTs, metric.ts),
    source: String(metric.source || 'shadow').slice(0, 64),
    op: String((ctx && ctx.name) || metric.op || 'unknown').slice(0, 200),
    phase: String(metric.phase || 'unknown').slice(0, 80),
    kind: (ctx && ctx.kind) || metric.kind || null,
    equality: (ctx && ctx.equality) || metric.equality || null,
    count,
    errorCount,
    totalMs,
    maxMs,
    pendingSum,
    maxPending,
    ...processIdentity(metric),
  };
}

function aggregateMetricRecords(items = []) {
  const out = new Map();
  for (const item of items || []) {
    const ctx = item && Object.prototype.hasOwnProperty.call(item, 'ctx') ? item.ctx : null;
    const metric = item && Object.prototype.hasOwnProperty.call(item, 'metric') ? item.metric : item;
    const rec = normalizeMetric(ctx, metric || {});
    if (!rec) continue;
    const key = [
      rec.bucketTs.toISOString(),
      rec.source,
      rec.op,
      rec.phase,
    ].join('\t');
    const cur = out.get(key);
    if (!cur) {
      out.set(key, { ...rec });
      continue;
    }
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
  }
  return [...out.values()];
}

const OUTBOX_COMPACT_SENTINEL = '__shadow_outbox_compacted';

function compactedOutboxArgs(argsHash, detail = {}) {
  const row = {
    [OUTBOX_COMPACT_SENTINEL]: true,
    argsHash: argsHash || null,
    originalBytes: detail.originalBytes == null ? null : detail.originalBytes,
    maxBytes: detail.maxBytes == null ? null : detail.maxBytes,
    reason: detail.reason || 'done_payload_released',
  };
  if (detail.estimatedBytes === true) row.estimatedBytes = true;
  return [row];
}

function roughJsonBytes(value, limit, seen = new Set()) {
  if (value === null || value === undefined) return 4;
  const t = typeof value;
  if (t === 'string') return 2 + Buffer.byteLength(value, 'utf8');
  if (t === 'number' || t === 'boolean') return String(value).length;
  if (t === 'bigint') return 2 + String(value).length;
  if (t !== 'object') return 2 + Buffer.byteLength(String(value), 'utf8');
  if (seen.has(value)) return limit + 1;
  seen.add(value);
  let total = 2;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) total += 1;
      total += roughJsonBytes(value[i], limit - total, seen);
      if (total > limit) break;
    }
  } else {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (i > 0) total += 1;
      total += 3 + Buffer.byteLength(key, 'utf8');
      total += roughJsonBytes(value[key], limit - total, seen);
      if (total > limit) break;
    }
  }
  seen.delete(value);
  return total;
}

function compactHashValue(value, depth = 0, seen = new Set()) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string') {
    return {
      t,
      bytes: Buffer.byteLength(value, 'utf8'),
      head: crypto.createHash('sha1').update(value.slice(0, 256)).digest('hex').slice(0, 16),
      tail: crypto.createHash('sha1').update(value.slice(-256)).digest('hex').slice(0, 16),
    };
  }
  if (t === 'number' || t === 'boolean') return value;
  if (t === 'bigint') return { t, value: String(value) };
  if (t !== 'object') return { t };
  if (seen.has(value)) return { t: 'circular' };
  if (depth >= 4) return { t: Array.isArray(value) ? 'array' : 'object' };
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = {
      t: 'array',
      length: value.length,
      first: value.length ? compactHashValue(value[0], depth + 1, seen) : null,
      last: value.length > 1 ? compactHashValue(value[value.length - 1], depth + 1, seen) : null,
    };
  } else {
    const keys = Object.keys(value).sort();
    out = { t: 'object', keys: keys.slice(0, 24), values: {} };
    for (const key of keys.slice(0, 24)) out.values[key] = compactHashValue(value[key], depth + 1, seen);
    if (keys.length > 24) out.keyCount = keys.length;
  }
  seen.delete(value);
  return out;
}

function compactArgsHash(args) {
  try {
    return crypto.createHash('sha1').update(JSON.stringify(compactHashValue(args))).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

function buildOutboxPayload(args = [], opts = {}) {
  const rawArgs = args == null ? [] : args;
  const maxBytes = Math.trunc(Number(opts.maxArgsBytes));
  if (opts.compactArgs === true && Number.isFinite(maxBytes) && maxBytes > 0) {
    const estimatedBytes = roughJsonBytes(rawArgs, maxBytes);
    if (estimatedBytes > maxBytes) {
      const argsHash = compactArgsHash(rawArgs) || hashArgs(rawArgs);
      const compactedArgs = compactedOutboxArgs(argsHash, {
        argCount: Array.isArray(rawArgs) ? rawArgs.length : 0,
        originalBytes: estimatedBytes,
        maxBytes,
        estimatedBytes: true,
        reason: 'args_json_too_large',
      });
      compactedArgs[0].argCount = Array.isArray(rawArgs) ? rawArgs.length : 0;
      return {
        argsHash,
        argsJson: JSON.stringify(compactedArgs),
        argsValue: compactedArgs,
        compacted: true,
        originalBytes: estimatedBytes,
        estimatedBytes: true,
        reason: 'args_json_too_large',
      };
    }
  }
  let argsJson;
  let argsHash;
  try {
    argsJson = JSON.stringify(rawArgs);
    argsHash = crypto.createHash('sha1').update(argsJson).digest('hex').slice(0, 16);
  } catch (e) {
    argsHash = hashArgs(rawArgs);
    const compactedArgs = compactedOutboxArgs(argsHash, {
      argCount: Array.isArray(rawArgs) ? rawArgs.length : 0,
      originalBytes: null,
      reason: 'args_json_unserializable',
    });
    compactedArgs[0].argCount = Array.isArray(rawArgs) ? rawArgs.length : 0;
    return {
      argsHash,
      argsJson: JSON.stringify(compactedArgs),
      argsValue: compactedArgs,
      compacted: true,
      originalBytes: null,
      reason: 'args_json_unserializable',
    };
  }
  const originalBytes = Buffer.byteLength(argsJson, 'utf8');
  if (opts.compactArgs === true && Number.isFinite(maxBytes) && maxBytes > 0 && originalBytes > maxBytes) {
    const compactedArgs = compactedOutboxArgs(argsHash, {
      argCount: Array.isArray(rawArgs) ? rawArgs.length : 0,
      originalBytes,
      maxBytes,
      reason: 'args_json_too_large',
    });
    compactedArgs[0].argCount = Array.isArray(rawArgs) ? rawArgs.length : 0;
    return {
      argsHash,
      argsJson: JSON.stringify(compactedArgs),
      argsValue: compactedArgs,
      compacted: true,
      originalBytes,
      reason: 'args_json_too_large',
    };
  }
  return {
    argsHash,
    argsJson,
    argsValue: rawArgs,
    compacted: false,
    originalBytes,
    reason: null,
  };
}

function isCompactedOutboxArgs(args) {
  return Array.isArray(args)
    && args[0]
    && typeof args[0] === 'object'
    && args[0][OUTBOX_COMPACT_SENTINEL] === true;
}

function resolveSourceIdentity(spec) {
  if (!spec) return null;
  const raw = typeof spec === 'function' ? spec() : spec;
  if (!raw) return null;
  const schema = raw.schema || raw.schemaName;
  const sqlitePath = raw.sqlitePath || raw.sqlite_path || null;
  const fingerprint = raw.fingerprint || (sqlitePath ? sqliteFingerprint(sqlitePath) : null);
  if (!schema || !fingerprint) {
    throw new Error('PgParityLogger sourceIdentity requires schema and sqlitePath or fingerprint');
  }
  return { schema, fingerprint, sqlitePath };
}

/*
 * ParityLogger — records divergences found when a ShadowBackend compares a
 * primary vs secondary engine. Chunk 1 has no shadow path, so the default
 * logger is a bounded in-memory ring (and optional console echo). Chunk 2
 * swaps in a DB-backed logger that writes the storage_parity_log table.
 *
 * Divergence records must never carry raw argument values (they could leak
 * private memory/session content) — callers pass a stable args hash + a diff
 * summary, not the data itself.
 */
class ParityLogger {
  constructor({ max = 500, echo = false } = {}) {
    this._buf = [];
    this._stats = new Map();
    this._metrics = new Map();
    this._coverage = new Map();
    this._outbox = [];
    this._outboxSeq = 1;
    this._max = max;
    this._echo = echo;
  }

  log(ctx, detail) {
    const rec = {
      ts: Date.now(),
      op: ctx && ctx.name,
      equality: ctx && ctx.equality,
      kind: detail && detail.kind,
      detail,
    };
    this._buf.push(rec);
    if (this._buf.length > this._max) this._buf.shift();
    if (this._echo) console.warn('[parity]', rec.op, rec.kind || '');
    return rec;
  }

  record(ctx, field, count = 1, opts = {}) {
    return this.recordStats([{ ctx, field, count, source: opts.source }])[0] || null;
  }

  recordStats(records = []) {
    const out = [];
    for (const item of records || []) {
      const ctx = item && item.ctx;
      const field = item && item.field;
      const count = item && item.count;
      if (!field) continue;
      const n = Math.max(0, Number(count) || 0);
      if (!n) continue;
      const source = String(item.source || (ctx && ctx.source) || 'shadow').slice(0, 64);
      const op = (ctx && ctx.name) || item.op || 'unknown';
      const key = `${source}\t${op}\t${field}`;
      this._stats.set(key, (this._stats.get(key) || 0) + n);
      out.push({ source, op, field, count: n });
    }
    return out;
  }

  stats(filter = {}) {
    const out = {
      reads: 0,
      writes: 0,
      compares: 0,
      mismatches: 0,
      hotKeyMismatches: 0,
      readErrors: 0,
      writeErrors: 0,
      outboxReplays: 0,
      outboxReplayErrors: 0,
      outboxReplayDead: 0,
      sessionRowRepairs: 0,
      sessionRowRepairErrors: 0,
      schemaDisabledOps: 0,
      perOp: {},
      perSource: {},
    };
    for (const [key, count] of this._stats.entries()) {
      const [source, op, field] = key.split('\t');
      if (filter.source && filter.source !== source) continue;
      if (filter.op && filter.op !== op) continue;
      out[field] = (out[field] || 0) + count;
      out.perOp[op] = out.perOp[op] || {};
      out.perOp[op][field] = (out.perOp[op][field] || 0) + count;
      out.perSource[source] = out.perSource[source] || { reads: 0, writes: 0, compares: 0, mismatches: 0, hotKeyMismatches: 0, readErrors: 0, writeErrors: 0, outboxReplays: 0, outboxReplayErrors: 0, outboxReplayDead: 0, sessionRowRepairs: 0, sessionRowRepairErrors: 0, schemaDisabledOps: 0, perOp: {} };
      out.perSource[source][field] = (out.perSource[source][field] || 0) + count;
      out.perSource[source].perOp[op] = out.perSource[source].perOp[op] || {};
      out.perSource[source].perOp[op][field] = (out.perSource[source].perOp[op][field] || 0) + count;
    }
    return out;
  }

  resetStats() { this._stats.clear(); }
  recent(n = 50) { return this._buf.slice(-n); }
  count() { return this._buf.length; }

  recordMetric(ctx, metric = {}) {
    const rows = this.recordMetrics([{ ctx, metric }]);
    return rows[0] || null;
  }

  recordMetrics(records = []) {
    const normalized = aggregateMetricRecords(records);
    for (const rec of normalized) {
      const bucket = rec.bucketTs.toISOString();
      const key = `${bucket}\t${rec.source}\t${rec.op}\t${rec.phase}`;
      const cur = this._metrics.get(key) || {
        bucketTs: bucket,
        source: rec.source,
        op: rec.op,
        phase: rec.phase,
        kind: rec.kind,
        equality: rec.equality,
        count: 0,
        errorCount: 0,
        totalMs: 0,
        maxMs: 0,
        pendingSum: 0,
        maxPending: 0,
        instanceId: rec.instanceId,
        processPid: rec.processPid,
      };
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
      this._metrics.set(key, cur);
    }
    return normalized;
  }

  metrics(filter = {}) {
    return [...this._metrics.values()]
      .filter((row) => (!filter.op || filter.op === row.op)
        && (!filter.source || filter.source === row.source)
        && (!filter.phase || filter.phase === row.phase))
      .sort((a, b) => a.bucketTs.localeCompare(b.bucketTs) || a.op.localeCompare(b.op) || a.phase.localeCompare(b.phase));
  }

  recordCoverage(ctx, detail = {}) {
    const op = (ctx && ctx.name) || detail.op || 'unknown';
    const source = String(detail.source || 'shadow');
    const implemented = detail.implemented !== false;
    const shadowed = detail.shadowed !== false;
    const key = `${source}\t${op}\t${implemented}\t${shadowed}`;
    const cur = this._coverage.get(key) || {
      source,
      op,
      kind: (ctx && ctx.kind) || detail.kind || null,
      equality: (ctx && ctx.equality) || detail.equality || null,
      implemented,
      shadowed,
      calls: 0,
    };
    cur.calls += Math.max(1, Number(detail.count) || 1);
    this._coverage.set(key, cur);
    return cur;
  }

  coverage(filter = {}) {
    return [...this._coverage.values()]
      .filter((row) => (!filter.op || filter.op === row.op)
        && (!filter.source || filter.source === row.source)
        && (filter.shadowed == null || filter.shadowed === row.shadowed));
  }

  enqueueOutbox(ctx, args = [], opts = {}) {
    const id = this._outboxSeq++;
    const identity = processIdentity(opts);
    const payload = buildOutboxPayload(args, opts);
    this._outbox.push({
      id,
      source: opts.source || 'shadow',
      op: (ctx && ctx.name) || 'unknown',
      kind: (ctx && ctx.kind) || null,
      equality: (ctx && ctx.equality) || null,
      argsHash: payload.argsHash,
      argsJson: payload.argsValue,
      status: 'pending',
      attempts: 0,
      error: null,
      detail: {
        transaction: opts.transaction === true,
        instanceId: identity.instanceId,
        processPid: identity.processPid,
        compacted: payload.compacted,
        originalBytes: payload.originalBytes,
        estimatedBytes: payload.estimatedBytes === true,
        compactReason: payload.reason,
      },
      instanceId: identity.instanceId,
      processPid: identity.processPid,
      nextAttemptAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    return id;
  }

  deleteOutbox(id) {
    const idx = this._outbox.findIndex((r) => r.id === id);
    if (idx < 0) return null;
    const [row] = this._outbox.splice(idx, 1);
    return {
      id: row.id,
      status: 'done',
      attempts: row.attempts,
      deleted: true,
      previousStatus: row.status,
    };
  }

  markOutbox(id, status, detail = {}) {
    const row = this._outbox.find((r) => r.id === id);
    if (!row) return null;
    const nextStatus = status || row.status;
    if (nextStatus === 'running' || (row.status === 'pending' && ['done', 'error', 'dead'].includes(nextStatus))) {
      row.attempts += 1;
    }
    row.status = nextStatus;
    row.error = detail && detail.error ? String(detail.error).slice(0, 2000) : null;
    row.detail = { ...(row.detail || {}), ...(detail || {}) };
    if (row.status === 'error') row.nextAttemptAt = Date.now() + 30000;
    if (row.status === 'done' && !isCompactedOutboxArgs(row.argsJson)) {
      row.argsJson = compactedOutboxArgs(row.argsHash, {
        originalBytes: row.detail && row.detail.originalBytes,
        reason: 'done_payload_released',
      });
      row.detail.doneCompacted = true;
      row.detail.doneCompactedAt = new Date().toISOString();
    }
    row.updatedAt = Date.now();
    return row;
  }

  pruneOutbox(filter = {}) {
    const status = filter.status || 'done';
    if (status !== 'done') return { deleted: 0, status, skipped: true };
    const limit = Math.max(1, Math.min(Number(filter.limit) || 5000, 100000));
    const retainMs = Math.max(0, Number(filter.retainMs == null ? filter.olderThanMs : filter.retainMs) || 0);
    const cutoff = filter.before != null ? Date.parse(String(filter.before)) : Date.now() - retainMs;
    if (!Number.isFinite(cutoff)) return { deleted: 0, status, skipped: true };
    let deleted = 0;
    this._outbox = this._outbox.filter((row) => {
      if (deleted >= limit || row.status !== status || row.updatedAt >= cutoff) return true;
      deleted += 1;
      return false;
    });
    return { deleted, status, cutoff: new Date(cutoff).toISOString() };
  }

  pruneTelemetry(filter = {}) {
    const now = Date.now();
    const metricsRetainMs = Math.max(0, Number(filter.metricsRetainMs) || 0);
    const parityRetainMs = Math.max(0, Number(filter.parityRetainMs) || 0);
    const metricsCutoff = new Date(now - metricsRetainMs).toISOString();
    const parityCutoff = new Date(now - parityRetainMs).toISOString();
    let metricsDeleted = 0;
    let parityDeleted = 0;
    if (metricsRetainMs > 0) {
      for (const key of [...this._metrics.keys()]) {
        const bucket = key.split('\t')[0];
        if (bucket < metricsCutoff) {
          this._metrics.delete(key);
          metricsDeleted += 1;
        }
      }
    }
    if (parityRetainMs > 0) {
      const cutoffMs = Date.parse(parityCutoff);
      const before = this._buf.length;
      this._buf = this._buf.filter((row) => !row.ts || row.ts >= cutoffMs);
      parityDeleted = before - this._buf.length;
    }
    return { metricsDeleted, parityDeleted, metricsCutoff, parityCutoff };
  }


  pendingOutbox(filter = {}) {
    const limit = Math.max(1, Math.min(Number(filter.limit) || 100, 5000));
    const now = Date.now();
    // op-ownership claim filter. `ops` (plural, array) restricts to the
    // caller's own owned-op allowlist so one tap can never claim another app's
    // rows (e.g. the Memda tap claiming CTM appendSessionMessageRows rows it has
    // no repair provider for). `op` (singular) remains for exact-op lookups.
    const opsSet = Array.isArray(filter.ops) && filter.ops.length ? new Set(filter.ops) : null;
    return this._outbox
      .filter((row) => !filter.status || row.status === filter.status)
      .filter((row) => !filter.source || row.source === filter.source)
      .filter((row) => !filter.op || row.op === filter.op)
      .filter((row) => !opsSet || opsSet.has(row.op))
      .filter((row) => filter.due === false || row.nextAttemptAt == null || row.nextAttemptAt <= now)
      .slice(0, limit);
  }

  outboxDepth(filter = {}) {
    const out = {};
    for (const row of this._outbox) {
      if (filter.source && row.source !== filter.source) continue;
      out[row.status] = (out[row.status] || 0) + 1;
    }
    return out;
  }

  claimOutbox(filter = {}) {
    const rows = this.pendingOutbox(filter);
    for (const row of rows) this.markOutbox(row.id, 'running', { replayClaim: true });
    return rows;
  }

  // Reclaim rows a dead/crashed process claimed into 'running' and never
  // finished — otherwise they are invisible to every future replay tick forever.
  reclaimStaleClaims(filter = {}) {
    const staleMs = Math.max(1000, Number(filter.staleMs) || 10 * 60 * 1000);
    const limit = Math.max(1, Math.min(Number(filter.limit) || 500, 5000));
    const cutoff = Date.now() - staleMs;
    let reclaimed = 0;
    for (const row of this._outbox) {
      if (reclaimed >= limit) break;
      if (row.status !== 'running') continue;
      if (filter.source && row.source !== filter.source) continue;
      if (row.updatedAt >= cutoff) continue;
      row.status = 'error';
      row.error = row.error || 'stale running claim reclaimed';
      row.detail = { ...(row.detail || {}), staleReclaim: true, staleReclaimAt: new Date().toISOString() };
      row.nextAttemptAt = Date.now();
      row.updatedAt = Date.now();
      reclaimed += 1;
    }
    return { reclaimed };
  }
}

// A shared no-op-ish default used by the mode selector until a real one is wired.
const nullParity = new ParityLogger();
const INTERNAL_METRIC_CTX = { name: 'storage.parity', kind: 'write', equality: 'exact' };

/*
 * PgParityLogger — writes divergences to storage.parity_log. Takes an existing
 * pg Pool (typically the PgBackend's), so this module never has to require 'pg'
 * and stays safe to load in SQLite-only boots. The `detail` it stores is the
 * verdict summary + args hash only — never raw argument/result values.
 */
class PgParityLogger {
  constructor(pool, { sourceIdentity = null, logger = console, ownsPool = false } = {}) {
    if (!pool) throw new Error('PgParityLogger requires a pg pool');
    this._pool = pool;
    this._ownsPool = ownsPool === true;
    this._sourceIdentity = sourceIdentity;
    this._sourceLogger = logger || { warn() {} };
    this._sourceGuardPromise = null;
    this._sourceGuardError = null;
    this._schemaPromise = null;
    this._internalMetrics = [];
    this._internalMetricMax = 10000;
  }

  async close() {
    if (this._ownsPool && this._pool && typeof this._pool.end === 'function') {
      await this._pool.end();
    }
  }

  _poolWaitDepth() {
    return Math.max(0, Math.trunc(Number(this._pool && this._pool.waitingCount) || 0));
  }

  _queueInternalMetric(ctx, phase, ms, opts = {}) {
    const n = Number(ms);
    if (!Number.isFinite(n)) return;
    if (this._internalMetrics.length >= this._internalMetricMax) this._internalMetrics.shift();
    const pending = this._poolWaitDepth();
    this._internalMetrics.push({
      ctx: ctx && ctx.name ? ctx : INTERNAL_METRIC_CTX,
      metric: {
        source: 'parity',
        phase,
        ms: n,
        error: opts.error === true,
        pending,
        maxPending: pending,
      },
    });
  }

  _takeInternalMetrics() {
    if (!this._internalMetrics.length) return [];
    const records = this._internalMetrics;
    this._internalMetrics = [];
    return records;
  }

  async _timedQuery(ctx, phaseBase, sql, params) {
    if (!this._pool || typeof this._pool.connect !== 'function') {
      const queryStart = monotonicNow();
      try {
        const result = await this._pool.query(sql, params);
        this._queueInternalMetric(ctx, `${phaseBase}_query`, elapsedMs(queryStart));
        return result;
      } catch (e) {
        this._queueInternalMetric(ctx, `${phaseBase}_query`, elapsedMs(queryStart), { error: true });
        throw e;
      }
    }

    const waitStart = monotonicNow();
    let client;
    try {
      client = await this._pool.connect();
      this._queueInternalMetric(ctx, `${phaseBase}_pool_wait`, elapsedMs(waitStart));
    } catch (e) {
      this._queueInternalMetric(ctx, `${phaseBase}_pool_wait`, elapsedMs(waitStart), { error: true });
      throw e;
    }

    const queryStart = monotonicNow();
    try {
      const result = await client.query(sql, params);
      this._queueInternalMetric(ctx, `${phaseBase}_query`, elapsedMs(queryStart));
      return result;
    } catch (e) {
      this._queueInternalMetric(ctx, `${phaseBase}_query`, elapsedMs(queryStart), { error: true });
      throw e;
    } finally {
      client.release();
    }
  }

  async _assertSourceIdentity() {
    if (!this._sourceIdentity) return null;
    if (this._sourceGuardError) throw this._sourceGuardError;
    if (!this._sourceGuardPromise) {
      this._sourceGuardPromise = (async () => {
        const identity = await Promise.resolve().then(() => resolveSourceIdentity(this._sourceIdentity));
        if (!identity) {
          this._sourceGuardPromise = null;
          return null;
        }
        return assertSourceIdentity(this._pool, identity, { mode: 'strict', logger: this._sourceLogger });
      })().catch((e) => {
        this._sourceGuardPromise = null;
        if (e && e.code === 'STORAGE_SOURCE_CONFLICT') this._sourceGuardError = e;
        throw e;
      });
    }
    return this._sourceGuardPromise;
  }

  async _ensureTelemetrySchema() {
    if (!this._schemaPromise) {
      this._schemaPromise = this._timedQuery(INTERNAL_METRIC_CTX, 'schema_ensure', `
        ALTER TABLE IF EXISTS storage.parity_stats
          ADD COLUMN IF NOT EXISTS source TEXT;
        UPDATE storage.parity_stats SET source = '' WHERE source IS NULL;
        ALTER TABLE IF EXISTS storage.parity_stats
          ALTER COLUMN source SET DEFAULT '',
          ALTER COLUMN source SET NOT NULL;
        DO $$
        DECLARE
          key_cols TEXT[];
        BEGIN
          IF to_regclass('storage.parity_stats') IS NOT NULL THEN
            SELECT array_agg(a.attname ORDER BY ord.n)
              INTO key_cols
              FROM pg_index i
              JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS ord(attnum, n) ON true
              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ord.attnum
             WHERE i.indrelid = 'storage.parity_stats'::regclass
               AND i.indisprimary;
            IF EXISTS (
              SELECT 1 FROM pg_constraint
               WHERE conrelid = 'storage.parity_stats'::regclass
                 AND conname = 'parity_stats_pkey'
            ) AND key_cols IS DISTINCT FROM ARRAY['source', 'op', 'field']::text[] THEN
              ALTER TABLE storage.parity_stats DROP CONSTRAINT parity_stats_pkey;
            END IF;
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint
               WHERE conrelid = 'storage.parity_stats'::regclass
                 AND conname = 'parity_stats_pkey'
            ) THEN
              ALTER TABLE storage.parity_stats ADD CONSTRAINT parity_stats_pkey PRIMARY KEY (source, op, field);
            END IF;
          END IF;
        EXCEPTION WHEN duplicate_object THEN
          NULL;
        END $$;
        ALTER TABLE IF EXISTS storage.shadow_metrics
          ADD COLUMN IF NOT EXISTS instance_id TEXT,
          ADD COLUMN IF NOT EXISTS process_pid INTEGER;
        ALTER TABLE IF EXISTS storage.shadow_outbox
          ADD COLUMN IF NOT EXISTS instance_id TEXT,
          ADD COLUMN IF NOT EXISTS process_pid INTEGER;
      `).catch((e) => {
        this._schemaPromise = null;
        throw e;
      });
    }
    return this._schemaPromise;
  }

  async log(ctx, detail) {
    await this._assertSourceIdentity();
    await this._timedQuery(ctx, 'parity_log',
      `INSERT INTO storage.parity_log (op, kind, equality, args_hash, detail)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        ctx && ctx.name,
        (detail && detail.kind) || 'unknown',
        ctx && ctx.equality,
        (detail && detail.argsHash) || null,
        JSON.stringify(detail || {}),
      ],
    );
  }

  async record(ctx, field, count = 1, opts = {}) {
    const rows = await this.recordStats([{ ctx, field, count, source: opts.source }]);
    return rows[0] || null;
  }

  async recordStats(records = []) {
    await this._assertSourceIdentity();
    await this._ensureTelemetrySchema();
    const aggregated = new Map();
    for (const item of records || []) {
      const field = item && item.field;
      if (!field) continue;
      const n = Math.max(0, Number(item.count) || 0);
      if (!n) continue;
      const source = String(item.source || (item.ctx && item.ctx.source) || 'shadow').slice(0, 64);
      const op = (item.ctx && item.ctx.name) || item.op || 'unknown';
      const key = `${source}\t${op}\t${field}`;
      const cur = aggregated.get(key) || { source, op, field, count: 0, ctx: item.ctx || INTERNAL_METRIC_CTX };
      cur.count += n;
      if (item.ctx && item.ctx.name) cur.ctx = item.ctx;
      aggregated.set(key, cur);
    }
    const rows = [...aggregated.values()];
    if (!rows.length) return [];
    const vals = [];
    const rowsSql = [];
    for (const row of rows) {
      const base = vals.length;
      rowsSql.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, now())`);
      vals.push(row.source, row.op, row.field, row.count);
    }
    await this._timedQuery(rows[0].ctx || INTERNAL_METRIC_CTX, 'stat_write',
      `INSERT INTO storage.parity_stats (source, op, field, count, updated_at)
       VALUES ${rowsSql.join(', ')}
       ON CONFLICT (source, op, field)
       DO UPDATE SET count = storage.parity_stats.count + excluded.count,
                     updated_at = excluded.updated_at`,
      vals,
    );
    return rows.map(({ source, op, field, count }) => ({ source, op, field, count }));
  }

  async recordMetric(ctx, metric = {}) {
    const requested = normalizeMetric(ctx, metric);
    const rows = await this.recordMetrics([{ ctx, metric }]);
    if (!requested) return rows[0] || null;
    return rows.find((row) => (
      row.source === requested.source
      && row.op === requested.op
      && row.phase === requested.phase
      && row.bucketTs.getTime() === requested.bucketTs.getTime()
    )) || rows[rows.length - 1] || null;
  }

  async recordMetrics(records = []) {
    await this._assertSourceIdentity();
    await this._ensureTelemetrySchema();
    const normalized = aggregateMetricRecords([...this._takeInternalMetrics(), ...records]);
    if (!normalized.length) return [];
    const chunkSize = 500;
    for (let offset = 0; offset < normalized.length; offset += chunkSize) {
      const chunk = normalized.slice(offset, offset + chunkSize);
      const vals = [];
      const rowsSql = [];
      for (const rec of chunk) {
        const base = vals.length;
        rowsSql.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}, now())`);
        vals.push(
          rec.bucketTs,
          rec.source,
          rec.op,
          rec.phase,
          rec.kind,
          rec.equality,
          rec.count,
          rec.errorCount,
          rec.totalMs,
          rec.maxMs,
          rec.pendingSum,
          rec.maxPending,
          rec.instanceId,
          rec.processPid,
        );
      }
      await this._timedQuery(INTERNAL_METRIC_CTX, 'metric_write',
        `INSERT INTO storage.shadow_metrics (
           bucket_ts, source, op, phase, kind, equality,
           count, error_count, total_ms, max_ms, pending_sum, max_pending,
           instance_id, process_pid, updated_at
         )
         VALUES ${rowsSql.join(', ')}
         ON CONFLICT (bucket_ts, source, op, phase)
         DO UPDATE SET count = storage.shadow_metrics.count + excluded.count,
                       error_count = storage.shadow_metrics.error_count + excluded.error_count,
                       total_ms = storage.shadow_metrics.total_ms + excluded.total_ms,
                       max_ms = GREATEST(storage.shadow_metrics.max_ms, excluded.max_ms),
                       pending_sum = storage.shadow_metrics.pending_sum + excluded.pending_sum,
                       max_pending = GREATEST(storage.shadow_metrics.max_pending, excluded.max_pending),
                       kind = COALESCE(storage.shadow_metrics.kind, excluded.kind),
                       equality = COALESCE(storage.shadow_metrics.equality, excluded.equality),
                       instance_id = excluded.instance_id,
                       process_pid = excluded.process_pid,
                       updated_at = excluded.updated_at`,
        vals,
      );
    }
    return normalized;
  }

  async recordCoverage(ctx, detail = {}) {
    await this._assertSourceIdentity();
    const op = (ctx && ctx.name) || detail.op || 'unknown';
    const source = String(detail.source || 'shadow').slice(0, 64);
    const implemented = detail.implemented !== false;
    const shadowed = detail.shadowed !== false;
    const count = Math.max(1, Number(detail.count) || 1);
    await this._timedQuery(ctx, 'coverage_write',
      `INSERT INTO storage.shadow_coverage (
         source, op, kind, equality, implemented, shadowed, calls, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (source, op, implemented, shadowed)
       DO UPDATE SET calls = storage.shadow_coverage.calls + excluded.calls,
                     kind = COALESCE(storage.shadow_coverage.kind, excluded.kind),
                     equality = COALESCE(storage.shadow_coverage.equality, excluded.equality),
                     updated_at = excluded.updated_at`,
      [
        source,
        op,
        (ctx && ctx.kind) || detail.kind || null,
        (ctx && ctx.equality) || detail.equality || null,
        implemented,
        shadowed,
        count,
      ],
    );
    return { source, op, implemented, shadowed, count };
  }

  async enqueueOutbox(ctx, args = [], opts = {}) {
    await this._assertSourceIdentity();
    await this._ensureTelemetrySchema();
    const serializeStart = monotonicNow();
    const payload = buildOutboxPayload(args, opts);
    this._queueInternalMetric(ctx, 'outbox_serialize', elapsedMs(serializeStart));
    const identity = processIdentity(opts);
    const detail = {
      transaction: opts.transaction === true,
      instanceId: identity.instanceId,
      processPid: identity.processPid,
      compacted: payload.compacted,
      originalBytes: payload.originalBytes,
      estimatedBytes: payload.estimatedBytes === true,
      compactReason: payload.reason,
    };
    const { rows } = await this._timedQuery(ctx, 'outbox_insert',
      `INSERT INTO storage.shadow_outbox (
         source, op, kind, equality, args_hash, args_json, status,
         attempts, next_attempt_at, detail, instance_id, process_pid, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending', 0, now(), $7::jsonb, $8, $9, now(), now())
       RETURNING id::bigint AS id`,
      [
        opts.source || 'shadow',
        (ctx && ctx.name) || 'unknown',
        (ctx && ctx.kind) || null,
        (ctx && ctx.equality) || null,
        payload.argsHash,
        payload.argsJson,
        JSON.stringify(detail),
        identity.instanceId,
        identity.processPid,
      ],
    );
    return rows[0] && rows[0].id;
  }

  async deleteOutbox(id) {
    await this._assertSourceIdentity();
    if (!id) return null;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'outbox_delete',
      `DELETE FROM storage.shadow_outbox
        WHERE id = $1
        RETURNING id::bigint AS id, status, attempts`,
      [id],
    );
    if (!rows[0]) return null;
    return {
      id: rows[0].id,
      status: 'done',
      attempts: Number(rows[0].attempts) || 0,
      deleted: true,
      previousStatus: rows[0].status,
    };
  }

  async markOutbox(id, status, detail = {}) {
    await this._assertSourceIdentity();
    if (!id) return null;
    const normalized = ['pending', 'running', 'done', 'error', 'dead'].includes(status) ? status : 'error';
    const error = detail && detail.error ? String(detail.error).slice(0, 4000) : null;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'outbox_mark',
      `UPDATE storage.shadow_outbox
          SET status = $2,
              attempts = CASE
                WHEN $2 = 'running' THEN attempts + 1
                WHEN status = 'pending' AND $2 IN ('done', 'error', 'dead') THEN attempts + 1
                ELSE attempts
              END,
              error = $3,
              args_json = CASE
                WHEN $2 = 'done'
                  THEN jsonb_build_array(jsonb_build_object(
                    $5::text, true,
                    'argsHash', args_hash,
                    'reason', 'done_payload_released',
                    'originalBytes', detail->'originalBytes'
                  ))
                ELSE args_json
              END,
              detail = COALESCE(detail, '{}'::jsonb) || $4::jsonb ||
                CASE
                  WHEN $2 = 'done' THEN jsonb_build_object('doneCompacted', true, 'doneCompactedAt', now())
                  ELSE '{}'::jsonb
                END,
              updated_at = now(),
              next_attempt_at = CASE
                WHEN $2 = 'error' THEN now() + make_interval(secs => LEAST(3600, 30 * GREATEST(1, LEAST(64, attempts + 1))))
                ELSE next_attempt_at
              END
        WHERE id = $1
        RETURNING id::bigint AS id, status, attempts`,
      [
        id,
        normalized,
        error,
        JSON.stringify(detail || {}),
        OUTBOX_COMPACT_SENTINEL,
      ],
    );
    return rows[0] || null;
  }

  async pruneOutbox(filter = {}) {
    await this._assertSourceIdentity();
    await this._ensureTelemetrySchema();
    const status = filter.status || 'done';
    if (status !== 'done') return { deleted: 0, status, skipped: true };
    const limit = Math.max(1, Math.min(Number(filter.limit) || 5000, 100000));
    const retainMs = Math.max(0, Number(filter.retainMs == null ? filter.olderThanMs : filter.retainMs) || 0);
    const cutoff = filter.before != null ? new Date(filter.before) : new Date(Date.now() - retainMs);
    if (!Number.isFinite(cutoff.getTime())) return { deleted: 0, status, skipped: true };
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'outbox_prune',
      `WITH doomed AS (
         SELECT id
           FROM storage.shadow_outbox
          WHERE status = $1 AND updated_at < $2
          ORDER BY updated_at ASC, id ASC
          LIMIT $3
       )
       DELETE FROM storage.shadow_outbox o
        USING doomed
        WHERE o.id = doomed.id
       RETURNING o.id::bigint AS id`,
      [status, cutoff, limit],
    );
    if (rows.length && filter.vacuumAnalyze === true) {
      try {
        await this._timedQuery(INTERNAL_METRIC_CTX, 'outbox_vacuum', 'VACUUM (ANALYZE) storage.shadow_outbox');
      } catch {
        /* retention must stay best-effort */
      }
    }
    return { deleted: rows.length, status, cutoff };
  }

  async pruneTelemetry(filter = {}) {
    await this._assertSourceIdentity();
    await this._ensureTelemetrySchema();
    const limit = Math.max(1, Math.min(Number(filter.limit) || 5000, 100000));
    const metricsRetainMs = Math.max(0, Number(filter.metricsRetainMs) || 14 * 24 * 60 * 60 * 1000);
    const parityRetainMs = Math.max(0, Number(filter.parityRetainMs) || 30 * 24 * 60 * 60 * 1000);
    const metricsCutoff = new Date(Date.now() - metricsRetainMs);
    const parityCutoff = new Date(Date.now() - parityRetainMs);
    let metricsDeleted = 0;
    let parityDeleted = 0;
    if (metricsRetainMs > 0) {
      const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'metric_prune',
        `WITH doomed AS (
           SELECT bucket_ts, source, op, phase
             FROM storage.shadow_metrics
            WHERE bucket_ts < $1
            ORDER BY bucket_ts ASC
            LIMIT $2
         )
         DELETE FROM storage.shadow_metrics m
          USING doomed
          WHERE m.bucket_ts = doomed.bucket_ts
            AND m.source = doomed.source
            AND m.op = doomed.op
            AND m.phase = doomed.phase
         RETURNING m.bucket_ts`,
        [metricsCutoff, limit],
      );
      metricsDeleted = rows.length;
    }
    if (parityRetainMs > 0) {
      const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'parity_prune',
        `WITH doomed AS (
           SELECT id
             FROM storage.parity_log
            WHERE ts < $1
            ORDER BY ts ASC, id ASC
            LIMIT $2
         )
         DELETE FROM storage.parity_log p
          USING doomed
          WHERE p.id = doomed.id
         RETURNING p.id`,
        [parityCutoff, limit],
      );
      parityDeleted = rows.length;
    }
    return { metricsDeleted, parityDeleted, metricsCutoff, parityCutoff };
  }


  async pendingOutbox(filter = {}) {
    await this._assertSourceIdentity();
    const where = [];
    const vals = [];
    const status = filter.status || 'error';
    vals.push(status);
    where.push(`status = $${vals.length}`);
    if (filter.source) { vals.push(filter.source); where.push(`source = $${vals.length}`); }
    if (filter.op) { vals.push(filter.op); where.push(`op = $${vals.length}`); }
    // op-ownership claim filter (see the in-memory ParityLogger for context).
    else if (Array.isArray(filter.ops) && filter.ops.length) {
      vals.push(filter.ops); where.push(`op = ANY($${vals.length}::text[])`);
    }
    if (filter.due !== false) where.push('next_attempt_at <= now()');
    vals.push(Math.max(1, Math.min(Number(filter.limit) || 100, 5000)));
    const sql = `SELECT id::bigint AS id, source, op, kind, equality,
                        args_hash, args_json, status, attempts, error, detail,
                        instance_id, process_pid,
                        created_at, updated_at, next_attempt_at
                   FROM storage.shadow_outbox
                  WHERE ${where.join(' AND ')}
                  ORDER BY updated_at ASC, id ASC
                  LIMIT $${vals.length}`;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'outbox_pending', sql, vals);
    return rows;
  }

  async outboxDepth(filter = {}) {
    await this._assertSourceIdentity();
    const where = [];
    const vals = [];
    if (filter.source) { vals.push(filter.source); where.push(`source = $${vals.length}`); }
    const sql = `SELECT status, count(*)::bigint AS count
                   FROM storage.shadow_outbox
                  ${where.length ? ' WHERE ' + where.join(' AND ') : ''}
                  GROUP BY status`;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'outbox_depth', sql, vals);
    const out = {};
    for (const row of rows) out[row.status] = Number(row.count) || 0;
    return out;
  }

  async claimOutbox(filter = {}) {
    await this._assertSourceIdentity();
    const where = [];
    const vals = [];
    const status = filter.status || 'error';
    vals.push(status);
    where.push(`status = $${vals.length}`);
    if (filter.source) { vals.push(filter.source); where.push(`source = $${vals.length}`); }
    if (filter.op) { vals.push(filter.op); where.push(`op = $${vals.length}`); }
    // op-ownership claim filter — each tap only claims ops its own
    // contract prefix owns (stamped by the tap's own configured `ops` allowlist
    // at call time), so e.g. the Memda tap never claims a CTM
    // appendSessionMessageRows row it has no repair provider for.
    else if (Array.isArray(filter.ops) && filter.ops.length) {
      vals.push(filter.ops); where.push(`op = ANY($${vals.length}::text[])`);
    }
    if (filter.due !== false) where.push('next_attempt_at <= now()');
    vals.push(Math.max(1, Math.min(Number(filter.limit) || 100, 5000)));
    const sql = `WITH picked AS (
                   SELECT id
                     FROM storage.shadow_outbox
                    WHERE ${where.join(' AND ')}
                    ORDER BY updated_at ASC, id ASC
                    LIMIT $${vals.length}
                    FOR UPDATE SKIP LOCKED
                 )
                 UPDATE storage.shadow_outbox o
                    SET status = 'running',
                        attempts = attempts + 1,
                        updated_at = now()
                   FROM picked
                  WHERE o.id = picked.id
              RETURNING o.id::bigint AS id, o.source, o.op, o.kind, o.equality,
                        o.args_hash, o.args_json, o.status, o.attempts, o.error, o.detail,
                        o.instance_id, o.process_pid,
                        o.created_at, o.updated_at, o.next_attempt_at`;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'outbox_claim', sql, vals);
    return rows;
  }

  // Reclaim rows a dead/crashed process claimed into 'running' and never
  // finished (markOutbox 'done'/'error'/'dead' never arrived) — otherwise they
  // are invisible to every future replay tick forever. Bounded, logged via the
  // caller's outboxReclaims stat.
  async reclaimStaleClaims(filter = {}) {
    await this._assertSourceIdentity();
    const staleMs = Math.max(1000, Number(filter.staleMs) || 10 * 60 * 1000);
    const where = [`status = 'running'`, `updated_at < now() - make_interval(secs => $1)`];
    const vals = [Math.floor(staleMs / 1000)];
    if (filter.source) { vals.push(filter.source); where.push(`source = $${vals.length}`); }
    vals.push(Math.max(1, Math.min(Number(filter.limit) || 500, 5000)));
    const sql = `WITH picked AS (
                   SELECT id
                     FROM storage.shadow_outbox
                    WHERE ${where.join(' AND ')}
                    ORDER BY updated_at ASC, id ASC
                    LIMIT $${vals.length}
                    FOR UPDATE SKIP LOCKED
                 )
                 UPDATE storage.shadow_outbox o
                    SET status = 'error',
                        error = COALESCE(o.error, 'stale running claim reclaimed'),
                        detail = COALESCE(o.detail, '{}'::jsonb)
                          || jsonb_build_object('staleReclaim', true, 'staleReclaimAt', now()),
                        updated_at = now(),
                        next_attempt_at = now()
                   FROM picked
                  WHERE o.id = picked.id
              RETURNING o.id::bigint AS id`;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'outbox_stale_reclaim', sql, vals);
    return { reclaimed: rows.length };
  }

  async stats(filter = {}) {
    await this._assertSourceIdentity();
    const where = [];
    const vals = [];
    if (filter.source) { vals.push(filter.source); where.push(`source = $${vals.length}`); }
    if (filter.op) { vals.push(filter.op); where.push(`op = $${vals.length}`); }
    const sql = `SELECT source, op, field, count::bigint AS count FROM storage.parity_stats${where.length ? ' WHERE ' + where.join(' AND ') : ''}`;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'stat_read', sql, vals);
    const out = {
      reads: 0,
      writes: 0,
      compares: 0,
      mismatches: 0,
      hotKeyMismatches: 0,
      readErrors: 0,
      writeErrors: 0,
      outboxReplays: 0,
      outboxReplayErrors: 0,
      outboxReplayDead: 0,
      sessionRowRepairs: 0,
      sessionRowRepairErrors: 0,
      schemaDisabledOps: 0,
      perOp: {},
      perSource: {},
    };
    for (const row of rows) {
      const count = Number(row.count) || 0;
      const source = row.source || 'legacy';
      out[row.field] = (out[row.field] || 0) + count;
      out.perOp[row.op] = out.perOp[row.op] || {};
      out.perOp[row.op][row.field] = (out.perOp[row.op][row.field] || 0) + count;
      out.perSource[source] = out.perSource[source] || { reads: 0, writes: 0, compares: 0, mismatches: 0, hotKeyMismatches: 0, readErrors: 0, writeErrors: 0, outboxReplays: 0, outboxReplayErrors: 0, outboxReplayDead: 0, sessionRowRepairs: 0, sessionRowRepairErrors: 0, schemaDisabledOps: 0, perOp: {} };
      out.perSource[source][row.field] = (out.perSource[source][row.field] || 0) + count;
      out.perSource[source].perOp[row.op] = out.perSource[source].perOp[row.op] || {};
      out.perSource[source].perOp[row.op][row.field] = (out.perSource[source].perOp[row.op][row.field] || 0) + count;
    }
    return out;
  }

  async count(filter = {}) {
    await this._assertSourceIdentity();
    const where = [];
    const vals = [];
    if (filter.op) { vals.push(filter.op); where.push(`op = $${vals.length}`); }
    if (filter.kind) { vals.push(filter.kind); where.push(`kind = $${vals.length}`); }
    const sql = `SELECT count(*)::int AS n FROM storage.parity_log${where.length ? ' WHERE ' + where.join(' AND ') : ''}`;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'parity_count', sql, vals);
    return rows[0].n;
  }

  async metrics(filter = {}) {
    await this._assertSourceIdentity();
    await this._ensureTelemetrySchema();
    const where = [];
    const vals = [];
    if (filter.op) { vals.push(filter.op); where.push(`op = $${vals.length}`); }
    if (filter.source) { vals.push(filter.source); where.push(`source = $${vals.length}`); }
    if (filter.phase) { vals.push(filter.phase); where.push(`phase = $${vals.length}`); }
    if (filter.since) { vals.push(filter.since); where.push(`bucket_ts >= $${vals.length}`); }
    const limit = Math.max(1, Math.min(Number(filter.limit) || 500, 5000));
    vals.push(limit);
    const sql = `SELECT bucket_ts, source, op, phase, kind, equality,
                        count::bigint AS count,
                        error_count::bigint AS error_count,
                        total_ms, max_ms,
                        pending_sum::bigint AS pending_sum,
                        max_pending,
                        instance_id,
                        process_pid
                   FROM storage.shadow_metrics
                  ${where.length ? ' WHERE ' + where.join(' AND ') : ''}
                  ORDER BY bucket_ts DESC, source, op, phase
                  LIMIT $${vals.length}`;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'metric_read', sql, vals);
    return rows.map((row) => ({
      bucketTs: row.bucket_ts,
      source: row.source,
      op: row.op,
      phase: row.phase,
      kind: row.kind,
      equality: row.equality,
      count: Number(row.count) || 0,
      errorCount: Number(row.error_count) || 0,
      totalMs: Number(row.total_ms) || 0,
      maxMs: Number(row.max_ms) || 0,
      pendingSum: Number(row.pending_sum) || 0,
      maxPending: Number(row.max_pending) || 0,
      instanceId: row.instance_id || null,
      processPid: row.process_pid == null ? null : Number(row.process_pid),
    }));
  }

  async coverage(filter = {}) {
    await this._assertSourceIdentity();
    const where = [];
    const vals = [];
    if (filter.op) { vals.push(filter.op); where.push(`op = $${vals.length}`); }
    if (filter.source) { vals.push(filter.source); where.push(`source = $${vals.length}`); }
    if (filter.shadowed != null) { vals.push(filter.shadowed); where.push(`shadowed = $${vals.length}`); }
    const limit = Math.max(1, Math.min(Number(filter.limit) || 500, 5000));
    vals.push(limit);
    const sql = `SELECT source, op, kind, equality, implemented, shadowed,
                        calls::bigint AS calls, updated_at
                   FROM storage.shadow_coverage
                  ${where.length ? ' WHERE ' + where.join(' AND ') : ''}
                  ORDER BY updated_at DESC, source, op
                  LIMIT $${vals.length}`;
    const { rows } = await this._timedQuery(INTERNAL_METRIC_CTX, 'coverage_read', sql, vals);
    return rows.map((row) => ({
      source: row.source,
      op: row.op,
      kind: row.kind,
      equality: row.equality,
      implemented: row.implemented,
      shadowed: row.shadowed,
      calls: Number(row.calls) || 0,
      updatedAt: row.updated_at,
    }));
  }

  async clear() {
    await this._timedQuery(INTERNAL_METRIC_CTX, 'parity_clear', 'TRUNCATE storage.parity_log');
    await this._timedQuery(INTERNAL_METRIC_CTX, 'stat_clear', 'TRUNCATE storage.parity_stats');
    try {
      await this._timedQuery(INTERNAL_METRIC_CTX, 'metric_clear', 'TRUNCATE storage.shadow_metrics');
    } catch (e) {
      if (!e || e.code !== '42P01') throw e;
    }
    try {
      await this._timedQuery(INTERNAL_METRIC_CTX, 'coverage_clear', 'TRUNCATE storage.shadow_coverage');
    } catch (e) {
      if (!e || e.code !== '42P01') throw e;
    }
    try {
      await this._timedQuery(INTERNAL_METRIC_CTX, 'outbox_clear', 'TRUNCATE storage.shadow_outbox');
    } catch (e) {
      if (!e || e.code !== '42P01') throw e;
    }
  }
}

module.exports = {
  ParityLogger,
  nullParity,
  PgParityLogger,
  normalizeMetric,
  metricBucketDate,
  hashArgs,
  compactedOutboxArgs,
  isCompactedOutboxArgs,
};
