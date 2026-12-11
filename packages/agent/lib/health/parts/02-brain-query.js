'use strict';
const S = require('../state');
const fs = require('fs');
const path = require('path');
const os = require('os');
const DEFAULT_RECENT_LIMIT = 80;
const DEFAULT_TOP_LIMIT = 20;
const NAMES_CAP = 10;
const SCHEDULER_RECENT_TICK_MAX_AGE_MS = 30_000;
const GOVERNOR_ACTIVE_LEASE_CAP = 20;
const CODE_VERSION_CACHE_TTL_MS = 60_000;



function _number(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function _iso(ms) {
  return new Date(ms).toISOString();
}

function _ageMs(iso, nowMs) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? Math.max(0, nowMs - t) : null;
}

function _safeText(value, limit = 160) {
  if (value == null) return '';
  return String(value)
    .replace(/\/Users\/[^/\s]+/g, '/Users/<user>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, 'C:\\Users\\<user>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>')
    .slice(0, limit);
}

function _addReason(reasons, reason) {
  if (!reason) return;
  reasons.push({
    code: reason.code,
    severity: reason.severity || 'warning',
    message: _safeText(reason.message || reason.code || 'readiness issue', 220),
    ...(reason.detail ? { detail: reason.detail } : {}),
  });
}

function _eventLoopReasons(eventLoop, options, nowMs) {
  const reasons = [];
  if (!eventLoop || eventLoop.enabled === false) return reasons;
  const currentMax = Math.max(
    _number(eventLoop.max_ms),
    _number(eventLoop.p99_ms),
  );
  const peak = _number(eventLoop.peak_ms);
  const lastWarning = eventLoop.last_warning || null;
  const lastWarningAge = lastWarning ? _ageMs(lastWarning.at, nowMs) : null;
  const lastWarningFresh = lastWarningAge != null && lastWarningAge <= options.eventLoopWarningFreshMs;
  const incidents = Array.isArray(eventLoop.incidents?.incidents)
    ? eventLoop.incidents.incidents
    : [];
  let retainedIncident = null;
  for (const incident of incidents) {
    const ageMs = _ageMs(incident?.at, nowMs);
    const delayMs = Math.max(0, _number(incident?.delay_ms ?? incident?.delayMs));
    const freshMs = delayMs >= 500
      ? options.eventLoopIncidentSevereFreshMs
      : options.eventLoopIncidentWarnFreshMs;
    if (ageMs == null || ageMs > freshMs) continue;
    if (!retainedIncident || delayMs > retainedIncident.delayMs) {
      retainedIncident = { incident, ageMs, delayMs };
    }
  }
  const recentMax = lastWarningFresh
    ? Math.max(currentMax, _number(lastWarning.maxMs), _number(lastWarning.max_ms))
    : currentMax;
  const observed = Math.max(recentMax, currentMax, retainedIncident?.delayMs || 0);
  const incidentDetail = retainedIncident ? {
    incident_age_ms: retainedIncident.ageMs,
    classification: _safeText(retainedIncident.incident.classification || 'unknown', 80),
  } : {};
  if (observed >= options.eventLoopBlockedMs) {
    _addReason(reasons, {
      code: 'event_loop_blocked',
      severity: 'error',
      message: `Event loop delay reached ${Math.round(observed)}ms.`,
      detail: { max_ms: Math.round(observed), peak_ms: Math.round(peak), last_warning_age_ms: lastWarningAge, ...incidentDetail },
    });
  } else if (observed >= options.eventLoopWarnMs) {
    _addReason(reasons, {
      code: 'event_loop_slow',
      severity: 'warning',
      message: `Event loop delay reached ${Math.round(observed)}ms.`,
      detail: { max_ms: Math.round(observed), peak_ms: Math.round(peak), last_warning_age_ms: lastWarningAge, ...incidentDetail },
    });
  }
  return reasons;
}

function _runtimeThresholds(op, options) {
  const workerTimeoutMs = _number(op?.meta?.worker_timeout_ms);
  if (workerTimeoutMs <= 0) {
    return {
      warnMs: options.runtimeActiveWarnMs,
      blockedMs: options.runtimeActiveBlockedMs,
      workerTimeoutMs: 0,
    };
  }
  const warnMs = Math.max(
    options.runtimeActiveWarnMs,
    Math.min(workerTimeoutMs * 0.75, Math.max(0, workerTimeoutMs - 15 * 1000)),
  );
  const blockedMs = Math.max(options.runtimeActiveBlockedMs, workerTimeoutMs + 15 * 1000);
  return {
    warnMs: Math.round(warnMs),
    blockedMs: Math.round(blockedMs),
    workerTimeoutMs: Math.round(workerTimeoutMs),
  };
}

function _runtimeReasons(runtime, options) {
  const reasons = [];
  const active = Array.isArray(runtime?.active) ? runtime.active : [];
  for (const op of active) {
    const ageMs = _number(op.ageMs);
    const thresholds = _runtimeThresholds(op, options);
    if (ageMs >= thresholds.blockedMs) {
      _addReason(reasons, {
        code: 'runtime_operation_stalled',
        severity: 'error',
        message: `${_safeText(op.name || 'operation')} has been active for ${Math.round(ageMs / 1000)}s.`,
        detail: {
          name: _safeText(op.name || 'operation'),
          age_ms: Math.round(ageMs),
          warn_threshold_ms: thresholds.warnMs,
          blocked_threshold_ms: thresholds.blockedMs,
          ...(thresholds.workerTimeoutMs > 0 ? { worker_timeout_ms: thresholds.workerTimeoutMs } : {}),
        },
      });
    } else if (ageMs >= thresholds.warnMs) {
      _addReason(reasons, {
        code: 'runtime_operation_long',
        severity: 'warning',
        message: `${_safeText(op.name || 'operation')} has been active for ${Math.round(ageMs / 1000)}s.`,
        detail: {
          name: _safeText(op.name || 'operation'),
          age_ms: Math.round(ageMs),
          warn_threshold_ms: thresholds.warnMs,
          blocked_threshold_ms: thresholds.blockedMs,
          ...(thresholds.workerTimeoutMs > 0 ? { worker_timeout_ms: thresholds.workerTimeoutMs } : {}),
        },
      });
    }
  }
  return reasons;
}

function _brainWriterReasons(writer, options) {
  const reasons = [];
  if (!writer || typeof writer !== 'object') return reasons;
  const pending = Math.max(0, Math.trunc(_number(writer.pending)));
  const maxDepth = Math.max(1, Math.trunc(_number(writer.maxDepth, 1)));
  if (writer.closed === true && pending > 0) {
    _addReason(reasons, {
      code: 'brain_writer_closed_with_pending',
      severity: 'error',
      message: `Brain writer is closed with ${pending} pending write${pending === 1 ? '' : 's'}.`,
      detail: { pending, max_depth: maxDepth },
    });
  }
  if (pending > 0 && pending / maxDepth >= options.brainQueueWarnRatio) {
    _addReason(reasons, {
      code: 'brain_writer_backlog',
      severity: 'warning',
      message: `Brain writer queue is ${pending}/${maxDepth}.`,
      detail: { pending, max_depth: maxDepth },
    });
  }
  return reasons;
}

// The brain READ pool's own start-failure state, per lane. A missing
// brainQuery ({} / {ready:false,unavailable:true}) has no `workers` array and
// therefore yields NO reason — "the service was never constructed" is not this
// rule's concern. Each slot carries start_failures / backoff_until /
// last_start_error; slot 0 is the interactive lane, the rest bulk.
function _brainQueryReasons(brainQuery, apiSnapshot, nowMs) {
  const reasons = [];
  const workers = Array.isArray(brainQuery?.workers) ? brainQuery.workers : [];
  const inBackoff = (w) => !w.ready && Date.parse(w.backoff_until || '') > nowMs;
  const interactive = workers.find((w) => w.latencyClass === 'interactive' && inBackoff(w)) || null;
  if (interactive) {
    _addReason(reasons, {
      code: 'brain_query_unavailable',
      severity: 'error',
      message: 'Memda brain reads are unavailable; the query service is restarting.',
      detail: {
        retry_after_ms: Date.parse(interactive.backoff_until) - nowMs,
        last_start_error: interactive.last_start_error || null,
        start_failures: Number(interactive.start_failures) || 0,
      },
    });
  }
  const bulkSlots = workers
    .filter((w) => w.latencyClass === 'bulk' && inBackoff(w))
    .map((w) => w.index);
  if (bulkSlots.length > 0) {
    _addReason(reasons, {
      code: 'brain_query_bulk_degraded',
      severity: 'warning',
      message: 'A Memda background brain-read worker is restarting.',
      detail: { slots: bulkSlots },
    });
  }
  if (apiSnapshot?.degraded === true) {
    _addReason(reasons, {
      code: 'api_snapshot_degraded',
      severity: 'warning',
      message: 'Memda status snapshot is stale.',
      detail: {
        last_error: apiSnapshot.last_error?.code || null,
        age_ms: apiSnapshot.age_ms ?? null,
      },
    });
  }
  return reasons;
}

function _serviceHealthReasons(serviceHealth) {
  const reasons = [];
  const level = String(serviceHealth?.level || '').toLowerCase();
  if (!level || level === 'ok' || level === 'info') return reasons;
  _addReason(reasons, {
    code: 'service_alert',
    severity: level === 'error' ? 'warning' : 'info',
    message: serviceHealth.message || serviceHealth.title || 'Service alert requires review.',
    detail: {
      level,
      title: _safeText(serviceHealth.title || ''),
      current: serviceHealth.counts?.current || 0,
    },
  });
  return reasons;
}

function buildServiceReadiness(inputs = {}, options = {}) {
  const opts = { ...S.READINESS_DEFAULTS, ...(options || {}) };
  const nowMs = _number(opts.nowMs, Date.now());
  const reasons = [
    ..._eventLoopReasons(inputs.eventLoop, opts, nowMs),
    ..._runtimeReasons(inputs.runtime, opts),
    ..._brainWriterReasons(inputs.brainWriter || inputs.brain_writer, opts),
    ..._brainQueryReasons(inputs.brainQuery || inputs.brain_query, inputs.apiSnapshot || inputs.api_snapshot, nowMs),
    ..._serviceHealthReasons(inputs.serviceHealth || inputs.service_health),
  ];
  const hasError = reasons.some((r) => r.severity === 'error');
  const hasWarning = reasons.some((r) => r.severity === 'warning');
  const status = hasError ? 'blocked' : hasWarning ? 'degraded' : 'ok';
  return {
    status,
    ok: status === 'ok',
    title: status === 'ok'
      ? 'Memda runtime ready'
      : status === 'blocked'
        ? 'Memda runtime blocked'
        : 'Memda runtime degraded',
    message: status === 'ok'
      ? 'Runtime probes are within expected limits.'
      : reasons[0]?.message || 'Runtime needs attention.',
    reasons,
    checked_at: _iso(nowMs),
  };
}

function _signature(readiness) {
  return [
    readiness.status,
    ...(readiness.reasons || []).map((r) => `${r.severity}:${r.code}`),
  ].join('|');
}

function getServiceReadiness(inputs = {}, options = {}) {
  return S.defaultTracker.snapshot(inputs, options);
}

function _now() {
  return Date.now();
}

function _durationMs(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : fallback;
}

function _safeName(name) {
  const raw = String(name || 'operation').trim() || 'operation';
  return raw
    .replace(/\/Users\/[^/\s]+/g, '/Users/<user>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, 'C:\\Users\\<user>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>')
    .slice(0, 120);
}

function _safeMeta(meta = {}) {
  const out = {};
  for (const [key, value] of Object.entries(meta || {})) {
    if (value == null) continue;
    const safeKey = String(key).replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 48);
    if (!safeKey) continue;
    if (typeof value === 'number' || typeof value === 'boolean') {
      out[safeKey] = value;
    } else if (typeof value === 'string') {
      out[safeKey] = _safeName(value);
    }
  }
  return out;
}

function beginOperation(name, meta = {}) {
  if (!S.runtimeDiagnosticsEnabled()) {
    return { id: 0, end() { return null; } };
  }
  const id = ++S.runtimeState.sequence;
  const safeName = _safeName(name);
  const startedAt = _now();
  S.runtimeState.active.set(id, {
    id,
    name: safeName,
    startedAt,
    meta: _safeMeta(meta),
  });
  return {
    id,
    end(extra = {}) {
      return endOperation(id, extra);
    },
  };
}

function endOperation(id, extra = {}) {
  const active = S.runtimeState.active.get(id);
  if (!active) return null;
  S.runtimeState.active.delete(id);
  const endedAt = _now();
  const durationMs = _durationMs(extra.durationMs, endedAt - active.startedAt);
  const ok = extra.ok !== false;
  const entry = {
    name: active.name,
    durationMs,
    ok,
    at: new Date(endedAt).toISOString(),
    meta: { ...active.meta, ..._safeMeta(extra.meta || {}) },
  };
  if (extra.error) entry.error = _safeName(extra.error?.code || extra.error?.name || 'error');
  recordOperation(entry.name, durationMs, { ok, error: entry.error, meta: entry.meta, atMs: endedAt });
  return entry;
}

function recordOperation(name, durationMs, options = {}) {
  if (!S.runtimeDiagnosticsEnabled()) return null;
  const safeName = _safeName(name);
  const ms = _durationMs(durationMs);
  let bucket = S.runtimeState.byName.get(safeName);
  if (!bucket) {
    bucket = {
      name: safeName,
      count: 0,
      ok: 0,
      failed: 0,
      totalMs: 0,
      maxMs: 0,
      samples: [],
      lastAt: null,
      lastError: null,
      lastMeta: {},
    };
    S.runtimeState.byName.set(safeName, bucket);
  }
  const safeMeta = _safeMeta(options.meta || {});
  bucket.count += 1;
  bucket.totalMs += ms;
  bucket.maxMs = Math.max(bucket.maxMs, ms);
  bucket.lastAt = new Date(options.atMs || _now()).toISOString();
  bucket.lastMeta = safeMeta;
  if (options.ok === false) {
    bucket.failed += 1;
    bucket.lastError = _safeName(options.error || 'error');
  } else {
    bucket.ok += 1;
  }
  bucket.samples.push(ms);
  if (bucket.samples.length > 128) bucket.samples.splice(0, bucket.samples.length - 128);

  S.runtimeState.recent.push({
    name: safeName,
    durationMs: ms,
    ok: options.ok !== false,
    at: bucket.lastAt,
    ...(Object.keys(safeMeta).length ? { meta: safeMeta } : {}),
    ...(options.error ? { error: _safeName(options.error) } : {}),
  });
  if (S.runtimeState.recent.length > DEFAULT_RECENT_LIMIT) {
    S.runtimeState.recent.splice(0, S.runtimeState.recent.length - DEFAULT_RECENT_LIMIT);
  }
}

function _percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function runtimeSnapshot(options = {}) {
  if (!S.runtimeDiagnosticsEnabled()) {
    S.runtimeState.active.clear();
    return {
      enabled: false,
      uptimeMs: _now() - S.runtimeState.startedAt,
      active: [],
      operations: [],
      recent: [],
    };
  }
  const now = _now();
  for (const [id, op] of S.runtimeState.active.entries()) {
    if (now - op.startedAt > S.MAX_ACTIVE_AGE_MS) S.runtimeState.active.delete(id);
  }
  const compact = options.compact === true;
  const topLimit = Math.max(1, Math.min(100, Number(options.topLimit) || DEFAULT_TOP_LIMIT));
  const recentLimit = Math.max(0, Math.min(DEFAULT_RECENT_LIMIT, Number(options.recentLimit) || 10));
  const operations = compact ? [] : Array.from(S.runtimeState.byName.values())
    .map((bucket) => ({
      name: bucket.name,
      count: bucket.count,
      failed: bucket.failed,
      avgMs: bucket.count ? Math.round(bucket.totalMs / bucket.count) : 0,
      maxMs: bucket.maxMs,
      p95Ms: _percentile(bucket.samples, 0.95),
      lastAt: bucket.lastAt,
      lastError: bucket.lastError,
      lastMeta: bucket.lastMeta || {},
    }))
    .sort((a, b) => b.maxMs - a.maxMs || b.count - a.count)
    .slice(0, topLimit);

  return {
    enabled: true,
    uptimeMs: now - S.runtimeState.startedAt,
    active: Array.from(S.runtimeState.active.values()).map((op) => ({
      id: op.id,
      name: op.name,
      ageMs: now - op.startedAt,
      meta: op.meta,
    })),
    operations,
    recent: !compact && recentLimit > 0 ? S.runtimeState.recent.slice(-recentLimit) : [],
  };
}

function resetRuntimeForTests() {
  S.runtimeState.startedAt = _now();
  S.runtimeState.sequence = 0;
  S.runtimeState.active.clear();
  S.runtimeState.byName.clear();
  S.runtimeState.recent.splice(0);
}

function resolveLiveDataDir(env = process.env) {
  const override = env.MEMDA_LIVE_DATA_DIR;
  if (override && String(override).trim()) return String(override);
  return path.join(os.homedir(), '.memda', 'live-data');
}

function namesOf(list) {
  return list.slice(0, NAMES_CAP).map((entry) => entry && entry.name).filter(Boolean);
}

// readDepsReadiness(env) -> { ok, missing, invalid, checkedAt, missingNames?, invalidNames? }
//   | { ok: null, reason: 'no-report' }   — file absent (older boot / doctor disabled)
//   | null                                — read/parse failed unexpectedly (never throws)
//
// Async on purpose (mirrors lib/process-liveness.js's readLivenessHeartbeatAgeMs):
// this is called from server.js's /healthz handler, which runs inside the
// foreground-contract request wrapper that flags synchronous fs calls as
// tripwire violations (lib/foreground-contract.js installSyncTripwires). The
// 60s cache only helps on the SECOND+ hit within its TTL — the first /healthz
// after boot (or after any cache eviction) must still not block the event
// loop with fs.existsSync/fs.readFileSync.
async function readDepsReadiness(env = process.env, now = Date.now()) {
  const liveDataDir = resolveLiveDataDir(env);
  const cached = S._depsCache.get(liveDataDir);
  if (cached && now - cached.at < S.DEPS_CACHE_TTL_MS) return cached.value;

  let value;
  try {
    const filePath = path.join(liveDataDir, 'deps-doctor-memda.json');
    let raw;
    try {
      raw = await fs.promises.readFile(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        S._depsCache.set(liveDataDir, { at: now, value: { ok: null, reason: 'no-report' } });
        return { ok: null, reason: 'no-report' };
      }
      throw err;
    }
    const parsed = JSON.parse(raw);
    const missingArr = Array.isArray(parsed.missing) ? parsed.missing : [];
    const invalidArr = Array.isArray(parsed.invalid) ? parsed.invalid : [];
    value = {
      ok: typeof parsed.ok === 'boolean' ? parsed.ok : null,
      missing: missingArr.length,
      invalid: invalidArr.length,
      checkedAt: parsed.at || null,
    };
    if (missingArr.length) value.missingNames = namesOf(missingArr);
    if (invalidArr.length) value.invalidNames = namesOf(invalidArr);
  } catch {
    // Unreadable / corrupt report — degrade to null, never throw. Distinct
    // from the "no-report" case above: that one is an EXPECTED absence
    // (older boots, doctor disabled), this one is an unexpected failure.
    value = null;
  }
  S._depsCache.set(liveDataDir, { at: now, value });
  return value;
}

// Test-only escape hatch so fixture-driven tests aren't stuck behind the
// 60s cache window.
function _resetDepsCacheForTests() {
  S._depsCache.clear();
}
function _projectActiveLeases(active, now) {
  const list = Array.isArray(active) ? active : [];
  return list
    .slice()
    .sort((a, b) => (Number(a.acquiredAt) || 0) - (Number(b.acquiredAt) || 0))
    .slice(0, GOVERNOR_ACTIVE_LEASE_CAP)
    .map((lease) => ({
      id: lease.id,
      name: lease.name,
      criticality: lease.criticality,
      heavy: lease.heavy === true,
      dbHeavy: lease.dbHeavy === true,
      ageMs: Math.max(0, now - (Number(lease.acquiredAt) || now)),
    }));
}

// Project the governor's host-pressure inputs onto /healthz.governor.host so a
// "hard" level is always explainable from the published signals. Pure; eight keys in this exact
// order. Null/missing input → level 'ok', the two counters 0, every other field null.
function _projectGovernorHost(host) {
  const h = host || {};
  const finiteOrNull = (value) => (
    value != null && Number.isFinite(Number(value)) ? Number(value) : null
  );
  return {
    level: h.level || 'ok',
    kernel_level: finiteOrNull(h.kernelLevel),
    swap_used_pct: finiteOrNull(h.swapUsedPct),
    swap_used_bytes: finiteOrNull(h.swapUsedBytes),
    swap_total_bytes: finiteOrNull(h.swapTotalBytes),
    swapouts_delta: finiteOrNull(h.swapoutsDelta),
    pageout_sustained_samples: Math.max(0, Number(h.pageoutSustainedSamples) || 0),
    sampled_at: Math.max(0, Number(h.sampledAt) || 0),
  };
}

function _findGitDir(startDir) {
  let dir = startDir;
  for (let i = 0; i < 12; i += 1) {
    const gitPath = path.join(dir, '.git');
    try {
      const stat = fs.statSync(gitPath);
      if (stat.isDirectory()) return gitPath;
      if (stat.isFile()) {
        const content = fs.readFileSync(gitPath, 'utf8');
        const m = /^gitdir:\s*(.+)\s*$/m.exec(content);
        if (m) {
          const gd = m[1].trim();
          return path.isAbsolute(gd) ? gd : path.resolve(dir, gd);
        }
      }
    } catch { /* expected: no .git at this level (or unreadable) — keep walking up to the repo/worktree root */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// A worktree's own gitdir holds its own HEAD (which branch/sha THIS checkout is
// on) but shares refs/packed-refs with the main repo via its `commondir` file —
// resolve a symbolic ref against whichever dir actually holds refs/packed-refs.
function _readGitSha(gitDir) {
  const headContent = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
  if (!/^ref:/.test(headContent)) return headContent || null; // detached HEAD: a raw sha
  const ref = headContent.replace(/^ref:\s*/, '').trim();
  let commonDir = gitDir;
  try {
    const raw = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    if (raw) commonDir = path.isAbsolute(raw) ? raw : path.resolve(gitDir, raw);
  } catch { /* expected: not a worktree (or no commondir file) — gitDir IS the common dir */ }
  try {
    const sha = fs.readFileSync(path.join(commonDir, ref), 'utf8').trim();
    if (sha) return sha;
  } catch { /* expected: no loose ref file — the ref may only exist packed below */ }
  try {
    const packed = fs.readFileSync(path.join(commonDir, 'packed-refs'), 'utf8');
    for (const line of packed.split('\n')) {
      if (line.endsWith(` ${ref}`)) return line.split(' ')[0];
    }
  } catch { /* expected: no packed-refs file — nothing left to try */ }
  return null;
}

function _readShaFromDir(startDir) {
  try {
    const gitDir = _findGitDir(startDir);
    return gitDir ? _readGitSha(gitDir) : null;
  } catch { // HANDLE: an unreadable/corrupt .git must never throw out of /healthz — report unknown.
    return null;
  }
}

// /healthz has a hard "no foreground sync I/O" contract (server.js's request path is
// instrumented and fails a request that does fs.statSync/readFileSync on its own
// stack). headSha therefore can NEVER be read synchronously from inside
// getCodeVersionStatus() on the request path — it is refreshed by this OWN
// background timer instead (off the request stack entirely), and
// getCodeVersionStatus() just returns the last value that timer already read.
// `gitDir` is a DI seam so a test can drive this SAME
// function/cache the production timer uses — point it at a temp checkout and
// assert the no-arg getCodeVersionStatus() (which only ever reads _headShaCache,
// never opts.gitDir's own separate cache below) flips sha_moved=true. The real
// timer below always calls this with no argument, i.e. the real __dirname.
function _refreshHeadShaCache(gitDir = S.__dirname, deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  const refreshDiskBuildHash = deps.refreshDiskBuildHash || S.buildIdentity.refreshDiskBuildHash;
  const fresh = _readShaFromDir(gitDir);
  S._headShaCache = { sha: fresh != null ? fresh : S._headShaCache.sha, at: now };
  // Re-hash the on-disk tree when the head sha moved (a commit landed) or every
  // MEMDA_CODE_HASH_REFRESH_MS (to catch uncommitted edits). Never awaited here — /healthz only
  // reads the last value; refreshDiskBuildHash REPORTs its own failure and keeps the previous hash.
  const disk = S.buildIdentity.getDiskBuildHash();
  const refreshMs = S.buildIdentity.resolveCodeHashRefreshMs();
  if (fresh != null && (fresh !== S._lastHashedHeadSha || now - disk.at >= refreshMs)) {
    S._lastHashedHeadSha = fresh;
    refreshDiskBuildHash().catch(() => { /* expected: refreshDiskBuildHash already REPORTs (one warn) and keeps the previous hash */ });
  }
}

function _resetCodeVersionCacheForTests() {
  S._headShaCache = { sha: S._bootSha, at: Date.now() };
  S._lastHashedHeadSha = S._bootSha;
  S._testGitDirCache.clear();
}

/**
 * Reads NO filesystem on the production path — headSha and both hashes are plain in-memory reads
 * of whatever the background timer/refresh last saw (see above); this keeps /healthz's "no
 * foreground sync I/O" contract intact even on a cache miss/expiry.
 *
 * @param {object} [opts]
 * @param {string} [opts.gitDir] test seam ONLY: read HEAD from this dir instead of the
 *   real checkout, synchronously and on-demand (never used by the production /healthz path)
 * @param {number} [opts.now] test seam: clock for the gitDir seam's own 60s cache
 * @param {string|null} [opts.buildHash] test seam: the boot hash to report (seam only)
 * @param {string|null} [opts.diskBuildHash] test seam: the on-disk hash to report (seam only)
 */
function getCodeVersionStatus(opts = {}) {
  if (opts.gitDir) {
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    let cache = S._testGitDirCache.get(opts.gitDir);
    if (!cache) {
      const boot = _readShaFromDir(opts.gitDir);
      cache = { bootSha: boot, headSha: boot, at: now };
      S._testGitDirCache.set(opts.gitDir, cache);
    } else if (now - cache.at >= CODE_VERSION_CACHE_TTL_MS) {
      const fresh = _readShaFromDir(opts.gitDir);
      cache.headSha = fresh != null ? fresh : cache.headSha;
      cache.at = now;
    }
    const buildHash = opts.buildHash || null;
    const diskBuildHash = opts.diskBuildHash || null;
    return S.memoryRuntime.withMemory({
      bootSha: cache.bootSha || null,
      headSha: cache.headSha || null,
      sha_moved: !!(cache.bootSha && cache.headSha && cache.bootSha !== cache.headSha),
      buildHash,
      diskBuildHash,
      disk_hash_at: null,
      stale: !!(buildHash && diskBuildHash && buildHash !== diskBuildHash),
    }, opts);
  }
  const buildHash = S.buildIdentity.getBuildHash();
  const disk = S.buildIdentity.getDiskBuildHash();
  return S.memoryRuntime.withMemory({
    bootSha: S._bootSha || null,
    headSha: S._headShaCache.sha || null,
    sha_moved: !!(S._bootSha && S._headShaCache.sha && S._bootSha !== S._headShaCache.sha),
    buildHash,
    diskBuildHash: disk.hash || null,
    disk_hash_at: disk.at || null,
    stale: !!(buildHash && disk.hash && buildHash !== disk.hash),
  }, opts);
}

/**
 * Pure: projects the brain read pool's per-lane start state for /healthz.
 * Returns null when the pool was never constructed (or its probe failed) —
 * `workers` is the only signal that distinguishes "no pool" from "pool up".
 *
 * @param {object|null} brainQuery  getSharedBrainReadPoolClient()?.getStatus({compact:true})
 * @param {object|null} apiSnapshot getApiSnapshot({compact:true})
 * @param {number} nowMs
 */
function _brainQueryHealthz(brainQuery, apiSnapshot, nowMs) {
  const workers = Array.isArray(brainQuery?.workers) ? brainQuery.workers : null;
  if (!workers) return null; // pool not constructed / probe failed
  const slot = workers.find((w) => w.latencyClass === 'interactive') || null;
  const backoffMs = slot ? Date.parse(slot.backoff_until || '') - nowMs : NaN;
  return {
    ready: !!slot?.ready,
    interactive_ready: !!slot?.ready,
    bulk_ready: workers.filter((w) => w.latencyClass === 'bulk' && w.ready).length,
    backoff_until: backoffMs > 0 ? slot.backoff_until : null,
    retry_after_ms: backoffMs > 0 ? backoffMs : null,
    last_start_error: slot?.last_start_error || null,
    snapshot_degraded: apiSnapshot?.degraded === true,
  };
}

/**
 * Pure: turns already-gathered in-memory probes into the /healthz body. Key ORDER is the
 * wire contract (pinned by tests-integration/healthz-shape-characterization.test.js) —
 * add new fields at the end of their object, never reorder. Every input is optional and
 * degrades to the same value the earlier inline handler produced when a probe failed.
 *
 * @param {object} inputs
 * @param {number|null} inputs.heartbeatMsAgo   process-liveness heartbeat age
 * @param {object|null} inputs.wal              last WAL measurement (null until the wal-checkpoint job's first run)
 * @param {{count:number,worst:string|null}|null} inputs.jobsStale
 * @param {object|null} inputs.eventLoop        eventLoopMonitor.stats({compact:true})
 * @param {object} inputs.governorStatus        getResourceGovernor().getStatus()
 * @param {object|null} inputs.depsReadiness    readDepsReadiness() result
 * @param {object} inputs.contractSnapshot      foregroundContract.snapshot({compact:true})
 * @param {string} inputs.contractMode
 * @param {boolean} inputs.shuttingDown
 * @param {boolean|null} inputs.mcpReady
 * @param {object|null} inputs.migrations       { gateway, bootJobs: { incomplete } }
 * @param {object|null} inputs.gatewayConfig    { running, configMissing?, configError? }
 * @param {object} inputs.budget                getSqliteConnectionBudgetStatus()
 * @param {{atMs:number|null, ageMs:number|null}} inputs.tick  scheduler's last tick
 * @param {boolean} inputs.zombieSuspect
 * @param {object|null} inputs.zombieStatus     scheduler.getZombieStatus()
 * @param {Array|undefined} inputs.jobsDisabled scheduler.getDisabledJobs() — [{name,reason,since,error}], default []. Informational only — does NOT flip readiness.
 * @param {object|null} inputs.writeLockStatus  { foreignHolder, heldMs } (packages/shared/sqlite-write-lock.js)
 * @param {object|null} inputs.schemaState      { version, targetVersion, ahead } (brain.getSchemaState()/runner status)
 * @param {object|null} inputs.brainQuery       getSharedBrainReadPoolClient()?.getStatus({compact:true}) — in-memory only
 * @param {object|null} inputs.apiSnapshot      getApiSnapshot({compact:true}) — in-memory only
 */
function composeHealthz(inputs = {}) {
  const governorStatus = inputs.governorStatus || {};
  const budget = inputs.budget || {};
  const tick = inputs.tick || { atMs: null, ageMs: null };
  const eventLoop = inputs.eventLoop;
  const contractSnapshot = inputs.contractSnapshot || {};
  const zombieStatus = inputs.zombieStatus || {};
  const jobsDisabled = Array.isArray(inputs.jobsDisabled) ? inputs.jobsDisabled : [];
  const now = Date.now();
  return {
    ok: true,
    pid: process.pid,
    uptime_s: Math.round(process.uptime()),
    liveness: { heartbeat_ms_ago: inputs.heartbeatMsAgo ?? null },
    // Last-measured WAL size (the wal-checkpoint job) — null until
    // that job's first run this boot (startDelayMs=150000).
    wal: inputs.wal ?? null,
    // Jobs whose time-since-last-success exceeds 3x their own
    // interval — count + worst offender name (see Scheduler.getJobsStaleness()).
    jobs_stale: inputs.jobsStale ?? null,
    // Bonus event-loop p99; { enabled: false } when the monitor isn't
    // running (e.g. MEMDA_RUNTIME_DIAGNOSTICS off).
    event_loop: eventLoop && eventLoop.enabled ? { p99_ms: eventLoop.p99_ms } : { enabled: false },
    governor: {
      level: governorStatus.level || 'ok',
      reason: governorStatus.reason || 'ok',
      // The raw host-pressure inputs behind (or alongside) the level — inserted
      // after reason so "hard" (or any level) is explainable. See _projectGovernorHost.
      host: _projectGovernorHost(governorStatus.pressure && governorStatus.pressure.host),
      since_ms: Math.max(0, Number(governorStatus.since_ms) || 0),
      rejected_by_class: governorStatus.rejected_by_class || {
        interactive: 0,
        background: 0,
        bulk: 0,
      },
      floor: governorStatus.floor || null,
      // Appended after floor so the byte-pinned
      // healthy shape (tests-integration/healthz-shape-characterization.test.js)
      // stays append-only — never reorder these ahead of the fields above.
      rejected_by_reason: governorStatus.rejectedByReason || governorStatus.rejected_by_reason || {},
      active: _projectActiveLeases(governorStatus.active, now),
      maxHeavy: Number.isFinite(governorStatus.maxHeavy) ? governorStatus.maxHeavy : null,
      maxDbHeavy: Number.isFinite(governorStatus.maxDbHeavy) ? governorStatus.maxDbHeavy : null,
      activeHeavy: Number.isFinite(governorStatus.activeHeavy) ? governorStatus.activeHeavy : 0,
      activeDbHeavy: Number.isFinite(governorStatus.activeDbHeavy) ? governorStatus.activeDbHeavy : 0,
    },
    readiness: {
      // Flipped at the very top of agent.js's teardown sequence so CTM's
      // supervisor sees "going away" immediately on SIGTERM/SIGINT.
      shutting_down: inputs.shuttingDown === true,
      // Real module-state probe, never an HTTP self-call.
      mcp: inputs.mcpReady ?? null,
      // Deps-doctor's last report, cached 60s. { ok: null,
      // reason: 'no-report' } when never written; null only on an unexpected read error.
      deps: inputs.depsReadiness ?? null,
      // Gateway migrate outcome + boot-job-retry's exhausted counter.
      migrations: inputs.migrations ?? null,
      // Honest passthrough of the gateway client's last known status.
      gatewayConfig: inputs.gatewayConfig ?? null,
      budget: budget.available > 0 || budget.over_budget === false,
      scheduler_recent_tick: tick.ageMs != null && tick.ageMs <= SCHEDULER_RECENT_TICK_MAX_AGE_MS,
      // The scheduler's systemic db-heavy-rejection clock (getZombieStatus().suspect).
      zombie_suspect: inputs.zombieSuspect === true,
      // (#6): non-null when the foreground contract's exemption ledger failed OPEN.
      foreground_ledger_error: contractSnapshot.ledger_error || null,
      // The zombie clock's rule + inputs, appended
      // after foreground_ledger_error — zombie_suspect above stays the pinned boolean.
      zombie: {
        suspect: zombieStatus.suspect === true,
        firstSystemicRejectAt: zombieStatus.firstSystemicRejectAt ?? null,
        rejectsInWindow: Number(zombieStatus.rejectsInWindow) || 0,
        lastCode: zombieStatus.lastCode ?? null,
        lastJob: zombieStatus.lastJob ?? null,
      },
      // Informational — a disabled background job (SQLITE_READONLY
      // write-forbidden) is not "not ready"; appended after zombie, same
      // append-only rule as the rest of this pinned shape.
      jobs_disabled: jobsDisabled,
      // The brain read pool's per-lane start state, appended after
      // jobs_disabled — same append-only rule as the rest of this pinned shape.
      brain_query: _brainQueryHealthz(inputs.brainQuery, inputs.apiSnapshot, now),
    },
    contract_mode: inputs.contractMode,
    // The write lock's foreign-hold incident projection —
    // appended at the very end of the top-level object (append-only).
    write_lock: {
      foreignHolder: inputs.writeLockStatus?.foreignHolder || null,
      heldMs: Number.isFinite(inputs.writeLockStatus?.heldMs) ? inputs.writeLockStatus.heldMs : null,
    },
    // Appended at the very end (append-only, same rule as write_lock above).
    code: getCodeVersionStatus(),
    schema: inputs.schemaState
      ? {
        version: inputs.schemaState.version ?? null,
        targetVersion: inputs.schemaState.targetVersion ?? null,
        ahead: inputs.schemaState.ahead === null ? null : inputs.schemaState.ahead === true,
      }
      : null,
  };
}
exports._number = _number;
exports._iso = _iso;
exports._ageMs = _ageMs;
exports._safeText = _safeText;
exports._addReason = _addReason;
exports._eventLoopReasons = _eventLoopReasons;
exports._runtimeThresholds = _runtimeThresholds;
exports._runtimeReasons = _runtimeReasons;
exports._brainWriterReasons = _brainWriterReasons;
exports._brainQueryReasons = _brainQueryReasons;
exports._serviceHealthReasons = _serviceHealthReasons;
exports.buildServiceReadiness = buildServiceReadiness;
exports._signature = _signature;
exports.getServiceReadiness = getServiceReadiness;
exports._now = _now;
exports._durationMs = _durationMs;
exports._safeName = _safeName;
exports._safeMeta = _safeMeta;
exports.beginOperation = beginOperation;
exports.endOperation = endOperation;
exports.recordOperation = recordOperation;
exports._percentile = _percentile;
exports.runtimeSnapshot = runtimeSnapshot;
exports.resetRuntimeForTests = resetRuntimeForTests;
exports.resolveLiveDataDir = resolveLiveDataDir;
exports.namesOf = namesOf;
exports.readDepsReadiness = readDepsReadiness;
exports._resetDepsCacheForTests = _resetDepsCacheForTests;
exports._projectActiveLeases = _projectActiveLeases;
exports._projectGovernorHost = _projectGovernorHost;
exports._findGitDir = _findGitDir;
exports._readGitSha = _readGitSha;
exports._readShaFromDir = _readShaFromDir;
exports._refreshHeadShaCache = _refreshHeadShaCache;
exports._resetCodeVersionCacheForTests = _resetCodeVersionCacheForTests;
exports.getCodeVersionStatus = getCodeVersionStatus;
exports._brainQueryHealthz = _brainQueryHealthz;
exports.composeHealthz = composeHealthz;
