'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const path = require('node:path');
const { boolFlag } = require('./env-flags');

// Tiny shared module for tagging the current synchronous operation. The
// always-on event-loop lag detector reads `getOp()` to identify what was
// running when a block fired. Without a tag, every [perf-lag] entry says
// `active op: (unknown)` and we can't tell which periodic task caused it.
//
// Why a module: the scheduler (lib/scheduler.js) and the main HTTP server
// both want to tag operations, but they run from different require trees.
// A single module-scoped `current` ensures they share the same tag.
//
// Cost: two property writes per wrapped call. Negligible.

let _current = null;
let _lastCompleted = null;
const _debug = process.env.CTM_PERF_DEBUG === '1';
const _als = process.env.CTM_ALS_ATTRIBUTION === '0' ? null : new AsyncLocalStorage();

// Thread origin tag. The db-owner worker (and read-pool workers) require this
// same module and inherit the parent's stdout/stderr, so a runSyncProbed()
// freeze-probe emitted FROM a worker thread lands in the same ctm.err as a
// main-loop freeze and is otherwise indistinguishable. A 6.7s import in the
// worker is OFF the event loop (correct!) but reads as a main-loop freeze.
// Tag worker-thread probes so they can't masquerade as main-loop blocks.
// Cached once at module load (cheap, never changes for a thread's lifetime).
const _isWorkerThread = (() => {
  try { return require('worker_threads').isMainThread === false; }
  catch { return false; }
})();
const _probeThreadTag = _isWorkerThread ? '[freeze-probe:worker]' : '[freeze-probe]';
let _eventLoopDelay = null;
let _eventLoopUtilizationBase = null;
try {
  if (!_isWorkerThread && process.env.CTM_EVENT_LOOP_DELAY_MONITOR !== '0') {
    const { monitorEventLoopDelay, performance } = require('perf_hooks');
    _eventLoopDelay = monitorEventLoopDelay({ resolution: Math.max(10, Number(process.env.CTM_EVENT_LOOP_DELAY_RESOLUTION_MS || 20)) });
    _eventLoopDelay.enable();
    if (typeof _eventLoopDelay.unref === 'function') _eventLoopDelay.unref();
    if (performance && typeof performance.eventLoopUtilization === 'function') {
      _eventLoopUtilizationBase = performance.eventLoopUtilization();
    }
  }
} catch {
  _eventLoopDelay = null;
  _eventLoopUtilizationBase = null;
}

// Perf diagnostic console output ([perf-lag] / [freeze-probe]) is OFF by default — once the hot
// paths are tuned, the per-block log lines are noise. The rolling stats are STILL recorded (always
// queryable at GET /api/diagnostics/event-loop), and CRITICAL freezes (>= PERF_CRITICAL_MS) are
// ALWAYS logged so a genuine multi-second stall is never silently swallowed. Flip CTM_PERF_LOGS=1
// (or CTM_PERF_DEBUG=1) to restore full verbose perf logging while debugging.
const PERF_CRITICAL_MS = (() => {
  const n = Number(process.env.CTM_PERF_CRITICAL_MS);
  return Number.isFinite(n) && n > 0 ? n : 2000;
})();
// Re-read the env each call so the flag is runtime-toggleable (and testable) — no restart needed
// to flip verbose perf logging on/off. Cheap: a couple of process.env property reads.
function perfLogsEnabled() {
  return process.env.CTM_PERF_LOGS === '1' || process.env.CTM_PERF_DEBUG === '1';
}
function shouldLogPerf(durMs) { return perfLogsEnabled() || Number(durMs) >= PERF_CRITICAL_MS; }

// Ring buffer of recently-completed spans. `getOp()` only names the single op active
// (or last completed within 1s) when a [perf-lag] block fires — but a freeze is often
// the SUM of several sync chunks running back-to-back after awaits, the last of which
// is `(unknown)`. This trail ("what ran in the last few seconds, and for how long")
// turns an anonymous block into an attributable one. Cheap: one push per span over a
// small threshold, capped length.
const _RECENT_SPAN_MIN_MS = (() => {
  const n = Number(process.env.CTM_PERF_SPAN_MIN_MS);
  return Number.isFinite(n) && n >= 0 ? n : 20;
})();
const _RECENT_SPANS_MAX = 24;
const _recentSpans = []; // {name, dur, start, end, owner?, sqlFingerprint?}
function _recordSpan(name, dur, metadata = {}) {
  if (dur < _RECENT_SPAN_MIN_MS) return;
  const end = Date.now();
  const span = { name, dur, start: end - dur, end };
  if (metadata && typeof metadata === 'object') {
    if (metadata.owner) span.owner = String(metadata.owner).slice(0, 120);
    if (metadata.sqlFingerprint) span.sqlFingerprint = String(metadata.sqlFingerprint).replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  _recentSpans.push(span);
  if (_recentSpans.length > _RECENT_SPANS_MAX) _recentSpans.shift();
}
function recordCompletedSpan(name, dur, metadata) {
  _recordSpan(String(name || 'sync'), Math.max(0, Number(dur) || 0), metadata);
}

// The block-evidence readers that used lib/mainloop-block-coverage.js and
// lib/mainloop-counter-scope.js moved to lib/mainloop-reporting.js (test-reach hub split).
// This module keeps the span ring and the GC counters and exposes them as getters in module.exports.

// sync-io-census sampling
// mode times fs calls itself (it wraps the call, not a callback `wrap()` can
// tag), so it needs to push an externally-timed span into the SAME ring that
// `main_sync_wait` overlap-matching reads (lib/mainloop-reporting.js's
// `findRecentSynchronousBlockEvidence`), with the caller's own start/end rather than
// `Date.now()` as the implicit end.
function recordExternalSpan(name, startMs, endMs, metadata = {}) {
  const start = Number(startMs);
  const end = Number(endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return;
  const dur = Math.max(0, end - start);
  if (dur < _RECENT_SPAN_MIN_MS) return;
  const span = { name: String(name || 'external'), dur, start, end };
  if (metadata && typeof metadata === 'object') {
    if (metadata.owner) span.owner = String(metadata.owner).slice(0, 120);
    if (metadata.sqlFingerprint) span.sqlFingerprint = String(metadata.sqlFingerprint).replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  _recentSpans.push(span);
  if (_recentSpans.length > _RECENT_SPANS_MAX) _recentSpans.shift();
}
// Most-recent-first list of spans that ended within maxAgeMs, plus their summed time
// grouped by name. Read only on the slow path (when a lag line is being emitted).
function getRecentSpans({ maxAgeMs = 3000, limit = 8 } = {}) {
  const cutoff = Date.now() - maxAgeMs;
  const recent = [];
  const byName = new Map();
  for (let i = _recentSpans.length - 1; i >= 0; i--) {
    const s = _recentSpans[i];
    if (s.end < cutoff) break;
    if (recent.length < limit) recent.push(s);
    byName.set(s.name, (byName.get(s.name) || 0) + s.dur);
  }
  const top = Array.from(byName.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, ms]) => ({ name, ms }));
  return { recent, top };
}

// Continuous event-loop budget. The lag detector feeds every block here so a
// rolling window of "blocked ms attributed by op" is queryable (GET /api/diagnostics/
// event-loop) instead of only grep-able after the fact. Cumulative-since-reset (?reset=1
// for windowed sampling), matching the write-lock diagnostics. Blocks >= the sleep
// threshold (laptop suspend → a giant wall-clock gap, not a real freeze) are bucketed
// separately so they don't pollute the named op stats.
const _SLEEP_BLOCK_MS = (() => {
  const n = Number(process.env.CTM_SLEEP_BLOCK_MS);
  return Number.isFinite(n) && n > 0 ? n : 20000;
})();
let _blockSince = Date.now();
let _blockCount = 0;
let _blockSumMs = 0;
let _blockMaxMs = 0;
let _blockUnknownMs = 0;
let _blockUnknown200To1000Ms = 0;
let _unknownEvidenceCount = 0;
let _unknownEvidenceMs = 0;
let _unknownCpuMs = 0;
let _unknownGcMs = 0;
let _unknownMinorPageFaults = 0;
let _unknownMajorPageFaults = 0;
let _unknownFsReadOps = 0;
let _unknownFsWriteOps = 0;
let _unknownVoluntaryContextSwitches = 0;
let _unknownInvoluntaryContextSwitches = 0;
let _unknownMinFreePagesPct = null;
let _unknownMaxLoadPerCore = null;
let _sleepCount = 0;
let _sleepMs = 0;
const _blockByOp = new Map(); // name -> { count, sumMs, maxMs }
const _unknownBySignal = new Map(); // signal -> { count, sumMs, maxMs }
const _RECENT_BLOCKS_MAX = 24;
const _recentBlocks = []; // {name, bucket, ms, at, lastCompleted, recentSpans}

// A SECOND, separate ring
// holding every non-sleep event-loop block by [at - ms, at], for all attributions — not only the
// `(unknown)` ones _recentBlocks keeps. An upload handler asks eventLoopBlockOverlap() how much
// block time fell inside its own request span, which is what makes a slow second attributable
// ("the host stalled under this request") instead of an unexplained latency.
// Structure of _recentBlocks above is deliberately untouched: this ring is additive and cheap
// (one push per recorded block, capped length).
const _EVENT_LOOP_BLOCK_RING_MAX = 64;
const _eventLoopBlockRing = []; // { at: endMs (Date.now at detection), ms: blockedMs, signal }
function _recordEventLoopBlockRing(blockedMs, evidence) {
  const signal = evidence && typeof evidence === 'object' && evidence.signal
    ? String(evidence.signal)
    : 'uncaptured';
  _eventLoopBlockRing.push({ at: Date.now(), ms: blockedMs, signal });
  if (_eventLoopBlockRing.length > _EVENT_LOOP_BLOCK_RING_MAX) _eventLoopBlockRing.shift();
}
// Oldest → newest blocks whose end time is at or after `sinceMs` (0 = the whole ring).
function getRecentEventLoopBlocks({ sinceMs = 0 } = {}) {
  const since = Number(sinceMs);
  const cutoff = Number.isFinite(since) ? since : 0;
  return _eventLoopBlockRing.filter(entry => entry.at >= cutoff).map(entry => ({ ...entry }));
}
// Sum of block time overlapping [startMs, endMs] (epoch ms, Date.now clock), plus the attribution
// signal of the largest overlapping block ('' when nothing overlapped). Each entry spans
// [at - ms, at]; a block that ended before the request started, or begins after it ended,
// contributes nothing.
function eventLoopBlockOverlap(startMs, endMs) {
  const start = Number(startMs);
  const end = Number(endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return { overlapMs: 0, dominantSignal: '', blocks: 0 };
  }
  let overlapMs = 0;
  let blocks = 0;
  let dominantOverlapMs = 0;
  let dominantSignal = '';
  for (const entry of _eventLoopBlockRing) {
    const overlap = Math.max(0, Math.min(entry.at, end) - Math.max(entry.at - entry.ms, start));
    if (overlap <= 0) continue;
    overlapMs += overlap;
    blocks += 1;
    if (overlap > dominantOverlapMs) {
      dominantOverlapMs = overlap;
      dominantSignal = entry.signal;
    }
  }
  return { overlapMs, dominantSignal, blocks };
}

// The memory snapshots below report only
// THIS isolate's process.memoryUsage(); worker-thread heap/external and live zstd decoder contexts
// live in the server-memory sampler's last row. server.js wires this to
// _serverMemorySampler.lastExtras(). A null/absent provider adds nothing; a throwing provider is
// swallowed so a diagnostic can never break the loop it is measuring.
let _memoryExtrasProvider = null;
function setMemoryExtrasProvider(fn) {
  _memoryExtrasProvider = typeof fn === 'function' ? fn : null;
}
function _memoryExtras() {
  if (!_memoryExtrasProvider) return null;
  try {
    const value = _memoryExtrasProvider();
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

function _recordRecentBlock(name, bucket, ms, runtimeEvidence = null) {
  const lastCompleted = _lastCompleted && Date.now() - _lastCompleted.end <= Math.max(1000, ms + 1000)
    ? { name: _lastCompleted.name, dur: _lastCompleted.dur, end: _lastCompleted.end }
    : null;
  const recentSpans = getRecentSpans({ maxAgeMs: Math.max(3000, ms + 1000), limit: 6 }).top;
  let evidence = null;
  try {
    const memory = process.memoryUsage();
    const usage = process.resourceUsage();
    evidence = {
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
      arrayBuffersBytes: memory.arrayBuffers,
      maxRssBytes: Math.max(0, Number(usage.maxRSS) || 0) * 1024,
      userCpuMicros: Math.max(0, Number(usage.userCPUTime) || 0),
      systemCpuMicros: Math.max(0, Number(usage.systemCPUTime) || 0),
      gcCount: _gcCount,
      gcMaxMs: Math.round(_gcMaxMs),
    };
  } catch {}
  if (runtimeEvidence && typeof runtimeEvidence === 'object') {
    evidence = { ...(evidence || {}), ...runtimeEvidence };
  }
  // Fold in the sampler's last per-worker/zstd numbers so the recorded memory carries them too.
  const extras = _memoryExtras();
  if (extras) evidence = { ...(evidence || {}), ...extras };
  _recentBlocks.push({ name, bucket, ms, at: Date.now(), lastCompleted, recentSpans, evidence });
  if (_recentBlocks.length > _RECENT_BLOCKS_MAX) _recentBlocks.shift();
}

// A run queue >= 2x the cores means the average runnable thread waits at least as long as it
// runs. Below that, preemption is normal scheduling and does not explain a multi-hundred-ms block.
const _OVERSUBSCRIBED_LOAD_PER_CORE = Number(process.env.CTM_OVERSUBSCRIBED_LOAD_PER_CORE) > 0
  ? Number(process.env.CTM_OVERSUBSCRIBED_LOAD_PER_CORE)
  : 2;

// The
// fall-through used to always say `main_descheduled`, which is dishonest: it fires for
// ANY off-CPU block with no span/GC/faults/load evidence at all, i.e. "we don't know."
// Only claim descheduling when there is host evidence for it — a run queue that is
// actually oversubscribed, or a measured jump in involuntary context switches (the
// kernel evicted us). Otherwise the block was waiting for a reason we cannot name, and the
// fall-through says exactly that: `off-cpu` (see the rung ordering in mainloop-reporting.js).
const MAINLOOP_DESCHED_LOAD = Number(process.env.CTM_MAINLOOP_DESCHED_LOAD) > 0
  ? Number(process.env.CTM_MAINLOOP_DESCHED_LOAD)
  : 1.5;
const MAINLOOP_DESCHED_INVOLCTX = Number(process.env.CTM_MAINLOOP_DESCHED_INVOLCTX) > 0
  ? Number(process.env.CTM_MAINLOOP_DESCHED_INVOLCTX)
  : 500;

let _hostCoresCache = 0;
function _hostCores() {
  if (_hostCoresCache > 0) return _hostCoresCache;
  try { _hostCoresCache = Math.max(1, require('node:os').cpus().length); } catch { _hostCoresCache = 1; }
  return _hostCoresCache;
}

function _recordUnknownAttribution(ms, evidence) {
  if (!evidence || !evidence.signal) return;
  _unknownEvidenceCount += 1;
  _unknownEvidenceMs += ms;
  _unknownCpuMs += Math.max(0, Number(evidence.cpuMs) || 0);
  _unknownGcMs += Math.max(0, Number(evidence.gcMsDelta) || 0);
  _unknownMinorPageFaults += Math.max(0, Number(evidence.minorPageFaultDelta) || 0);
  _unknownMajorPageFaults += Math.max(0, Number(evidence.majorPageFaultDelta) || 0);
  _unknownFsReadOps += Math.max(0, Number(evidence.fsReadDelta) || 0);
  _unknownFsWriteOps += Math.max(0, Number(evidence.fsWriteDelta) || 0);
  _unknownVoluntaryContextSwitches += Math.max(0, Number(evidence.voluntaryContextSwitchDelta) || 0);
  _unknownInvoluntaryContextSwitches += Math.max(0, Number(evidence.involuntaryContextSwitchDelta) || 0);
  if (Number.isFinite(Number(evidence.freePagesPct))) {
    const pct = Number(evidence.freePagesPct);
    _unknownMinFreePagesPct = _unknownMinFreePagesPct === null ? pct : Math.min(_unknownMinFreePagesPct, pct);
  }
  if (Number.isFinite(Number(evidence.loadPerCore))) {
    const lpc = Number(evidence.loadPerCore);
    _unknownMaxLoadPerCore = _unknownMaxLoadPerCore === null ? lpc : Math.max(_unknownMaxLoadPerCore, lpc);
  }
  const key = String(evidence.signal);
  const entry = _unknownBySignal.get(key) || { count: 0, sumMs: 0, maxMs: 0 };
  entry.count += 1;
  entry.sumMs += ms;
  if (ms > entry.maxMs) entry.maxMs = ms;
  _unknownBySignal.set(key, entry);
}

// GC-pause attribution. A major GC on CTM's multi-GB heap can pause the loop
// 100-400ms, and the lag detector blames that pause on whatever synchronous op
// happened to be running (pty:processData, scrollback-snapshot, ...) — producing
// scattered ~400ms blocks with no single fixable cause. Observing GC directly
// lets the diagnostic answer "was that block GC or real CPU?": compare gc.maxMs
// to maxBlockMs (close → the big block was a GC pause, not code to optimize).
// Read-only: receiving GC entries does not change GC behavior. The observer is
// cheap (V8 emits these regardless; the callback only bumps counters). Disable
// with CTM_TRACK_GC=0 if the observer itself is ever suspected.
let _gcCount = 0;
let _gcMs = 0;
let _gcMaxMs = 0;
const _gcByKind = new Map(); // kind -> { count, ms, maxMs }
// performance GC entry `kind` flags (perf_hooks NODE_PERFORMANCE_GC_*).
const _GC_KIND = { 1: 'minor', 2: 'major', 4: 'incremental', 8: 'weakcb' };
let _gcObserver = null;
function _startGcObserver() {
  if (_gcObserver || process.env.CTM_TRACK_GC === '0') return;
  try {
    const { PerformanceObserver } = require('perf_hooks');
    _gcObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const ms = Number(entry.duration) || 0;
        _gcCount += 1;
        _gcMs += ms;
        if (ms > _gcMaxMs) _gcMaxMs = ms;
        const flag = entry.detail ? entry.detail.kind : entry.kind;
        const kind = _GC_KIND[flag] || 'gc';
        const e = _gcByKind.get(kind) || { count: 0, ms: 0, maxMs: 0 };
        e.count += 1; e.ms += ms; if (ms > e.maxMs) e.maxMs = ms;
        _gcByKind.set(kind, e);
      }
    });
    _gcObserver.observe({ entryTypes: ['gc'], buffered: false });
    if (typeof _gcObserver.unref === 'function') _gcObserver.unref();
  } catch { _gcObserver = null; }
}
_startGcObserver();

function recordEventLoopBlock(name, blockedMs, options = {}) {
  const ms = Math.max(0, Number(blockedMs) || 0);
  if (ms <= 0) return;
  const suspectedSleep = options.suspectedSleep === undefined
    ? isSuspectedSleepBlock(ms)
    : options.suspectedSleep === true;
  if (suspectedSleep) { _sleepCount += 1; _sleepMs += ms; return; }
  // The overlap ring holds EVERY non-sleep block (any attribution), so a request span can be
  // checked against all of them — not just the `(unknown)` subset _recentBlocks records below.
  _recordEventLoopBlockRing(ms, options.evidence);
  _blockCount += 1;
  _blockSumMs += ms;
  if (ms > _blockMaxMs) _blockMaxMs = ms;
  const rawKey = String(name || '(unknown)');
  const isUnknown = rawKey.includes('(unknown)');
  const key = rawKey === '(unknown)' && ms >= 200 && ms < 1000
    ? '(unknown:200-1000)'
    : rawKey;
  if (isUnknown) {
    _blockUnknownMs += ms;
    if (ms >= 200 && ms < 1000) _blockUnknown200To1000Ms += ms;
    _recordUnknownAttribution(ms, options.evidence);
    _recordRecentBlock(rawKey, key, ms, options.evidence);
  }
  const e = _blockByOp.get(key) || { count: 0, sumMs: 0, maxMs: 0 };
  e.count += 1; e.sumMs += ms; if (ms > e.maxMs) e.maxMs = ms;
  _blockByOp.set(key, e);
}
function getEventLoopStats({ reset = false } = {}) {
  const now = Date.now();
  const windowMs = Math.max(1, now - _blockSince);
  let elu = { enabled: false };
  try {
    const { performance } = require('perf_hooks');
    if (!_isWorkerThread && typeof performance.eventLoopUtilization === 'function') {
      const current = performance.eventLoopUtilization();
      const delta = _eventLoopUtilizationBase
        ? performance.eventLoopUtilization(current, _eventLoopUtilizationBase)
        : current;
      elu = {
        enabled: true,
        utilization: Math.round(1000 * Number(delta.utilization || 0)) / 1000,
        activeMs: Math.round(Number(delta.active || 0)),
        idleMs: Math.round(Number(delta.idle || 0)),
      };
      if (reset) _eventLoopUtilizationBase = current;
    }
  } catch {}
  const nsToMs = (value) => {
    const n = Number(value || 0);
    return Number.isFinite(n) ? Math.round(n / 1e6) : 0;
  };
  const delay = _eventLoopDelay
    ? {
        enabled: true,
        maxMs: nsToMs(_eventLoopDelay.max),
        meanMs: nsToMs(_eventLoopDelay.mean),
        p99Ms: nsToMs(_eventLoopDelay.percentile(99)),
      }
    : { enabled: false };
  const topOps = Array.from(_blockByOp.entries())
    .map(([name, e]) => ({ name, count: e.count, sumMs: e.sumMs, maxMs: e.maxMs }))
    .sort((a, b) => b.sumMs - a.sumMs)
    .slice(0, 15);
  const unknownSignals = Array.from(_unknownBySignal.entries())
    .map(([name, entry]) => ({ name, count: entry.count, sumMs: entry.sumMs, maxMs: entry.maxMs }))
    .sort((a, b) => b.sumMs - a.sumMs);
  const gcByKind = Array.from(_gcByKind.entries())
    .map(([kind, e]) => ({ kind, count: e.count, ms: Math.round(e.ms), maxMs: Math.round(e.maxMs) }))
    .sort((a, b) => b.ms - a.ms);
  const snap = {
    windowMs,
    blocks: _blockCount,
    totalBlockedMs: _blockSumMs,
    maxBlockMs: _blockMaxMs,
    busyPct: Math.round(1000 * _blockSumMs / windowMs) / 10, // % of wall-clock spent in >threshold blocks
    unknownMs: _blockUnknownMs,
    unknown200To1000Ms: _blockUnknown200To1000Ms,
    unknownSharePct: _blockSumMs > 0 ? Math.round(100 * _blockUnknownMs / _blockSumMs) : 0,
    unknownAttribution: {
      capturedCount: _unknownEvidenceCount,
      capturedMs: _unknownEvidenceMs,
      coveragePct: _blockUnknownMs > 0
        ? Math.min(100, Math.round(100 * _unknownEvidenceMs / _blockUnknownMs))
        : 0,
      signals: unknownSignals,
      cpuMs: Math.round(_unknownCpuMs),
      gcMs: Math.round(_unknownGcMs),
      minorPageFaults: _unknownMinorPageFaults,
      majorPageFaults: _unknownMajorPageFaults,
      fsReadOps: _unknownFsReadOps,
      fsWriteOps: _unknownFsWriteOps,
      voluntaryContextSwitches: _unknownVoluntaryContextSwitches,
      involuntaryContextSwitches: _unknownInvoluntaryContextSwitches,
      minFreePagesPct: _unknownMinFreePagesPct,
      // Peak run-queue depth per core seen during an unattributed block. >=2 means the main
      // thread was competing for a core, not doing work — the `off-cpu` rung's loadPerCore context.
      maxLoadPerCore: _unknownMaxLoadPerCore,
      hostCores: _hostCores(),
    },
    suspectedSleep: { count: _sleepCount, ms: _sleepMs },
    topOps,
    recentBlocks: _recentBlocks.slice(-15).reverse(),
    // GC pauses over the same window. Compare gc.maxMs to maxBlockMs: if they're
    // close, the worst block was a GC pause (heap pressure), not a sync op to
    // optimize. enabled:false means the observer was turned off (CTM_TRACK_GC=0).
    gc: {
      enabled: !!_gcObserver,
      count: _gcCount,
      ms: Math.round(_gcMs),
      maxMs: Math.round(_gcMaxMs),
      byKind: gcByKind,
    },
    delay,
    elu,
    memory: (() => {
      try {
        const memory = process.memoryUsage();
        const usage = process.resourceUsage();
        // Append the sampler's last per-worker/zstd numbers (null/absent provider adds nothing).
        return { ...memory, maxRssBytes: Math.max(0, Number(usage.maxRSS) || 0) * 1024, ...(_memoryExtras() || {}) };
      } catch { return null; }
    })(),
  };
  if (reset) {
    _blockSince = now; _blockCount = 0; _blockSumMs = 0; _blockMaxMs = 0;
    _blockUnknownMs = 0; _blockUnknown200To1000Ms = 0; _sleepCount = 0; _sleepMs = 0; _blockByOp.clear();
    _unknownEvidenceCount = 0; _unknownEvidenceMs = 0; _unknownCpuMs = 0; _unknownGcMs = 0;
    _unknownMinorPageFaults = 0; _unknownMajorPageFaults = 0; _unknownFsReadOps = 0; _unknownFsWriteOps = 0;
    _unknownVoluntaryContextSwitches = 0; _unknownInvoluntaryContextSwitches = 0;
    _unknownMinFreePagesPct = null; _unknownMaxLoadPerCore = null; _unknownBySignal.clear();
    _recentBlocks.length = 0;
    _eventLoopBlockRing.length = 0;
    _gcCount = 0; _gcMs = 0; _gcMaxMs = 0; _gcByKind.clear();
    try { if (_eventLoopDelay) _eventLoopDelay.reset(); } catch {}
  }
  return snap;
}

// A span's WALL time is not its COST. When the machine is under memory/IO pressure the main thread
// gets descheduled or page-faults mid-span, and a span that does almost no work still measures
// hundreds of ms. That is a STALL, not an expense, and the two demand opposite responses: you fix a
// stall by relieving the pressure, and you fix an expense by making the code cheaper. Optimizing a
// stalled span achieves nothing and any "win" you measure afterwards is noise.
//
// This is not hypothetical. A span can report hundreds of ms while its mapper `(res) => res || null`
// costs microseconds: the time was pure stall, and a whole instrumentation family can record that
// same artifact.
//
// So record CPU alongside wall time. process.cpuUsage() is process-WIDE (it includes every worker
// thread), which means it cannot prove the main thread WAS computing — a busy read-pool worker
// inflates it. But it can prove the main thread was NOT: if the entire process burned less CPU than
// this span's wall time, then no single thread in it — main included — can have been running flat
// out for the span. That one-directional inference is all we need, and it is conservative: it will
// only ever under-report stalls, never invent one.
const _CPU_ATTRIB = process.env.CTM_PERF_CPU_ATTRIBUTION !== '0';
// Below this ratio of cpu:wall the span was demonstrably off-CPU for most of its duration.
const _OFF_CPU_RATIO = 0.5;

// process.cpuUsage() costs ~292ns — 4x the rest of wrap() — and wrap() is on hot paths
// (pty:processData fires per data chunk across every streaming session). Paying that per span to
// answer a question that only matters for spans over 100ms is a bad trade, so cache the reading
// and refresh it at most every _CPU_CACHE_MS.
//
// The cost of the cache is that cpu0 can be up to _CPU_CACHE_MS stale, so cpuMs may include a
// little CPU burned just BEFORE the span. That error is bounded, small next to the >100ms spans
// this is used on, and — importantly — it errs toward OVER-counting CPU, which can only ever make
// us *miss* a stall, never invent one. The detector stays conservative in the same direction as
// the process-wide reading itself.
const _CPU_CACHE_MS = 10;
let _cpuCache = null;
let _cpuCacheAt = 0;

function _cpuStart() {
  if (!_CPU_ATTRIB) return null;
  const now = Date.now();
  if (_cpuCache && now - _cpuCacheAt < _CPU_CACHE_MS) return _cpuCache;
  try {
    _cpuCache = process.cpuUsage();
    _cpuCacheAt = now;
    return _cpuCache;
  } catch { return null; }
}

// One call on the common path (_cpuStart); this second one only runs on the slow path.
function _cpuMsSince(cpu0) {
  if (!cpu0) return null;
  try {
    const d = process.cpuUsage(cpu0); // microseconds since cpu0
    return Math.round((d.user + d.system) / 1000);
  } catch { return null; }
}

// Did this span spend most of its wall time OFF the CPU? Null cpuMs = unknown, so say no.
function isOffCpuSpan(durMs, cpuMs) {
  if (!(durMs > 0) || cpuMs == null) return false;
  return cpuMs < durMs * _OFF_CPU_RATIO;
}

function getOp() {
  if (_current) return { ..._current, active: true };
  const continuation = _als?.getStore?.();
  if (continuation) return { ...continuation, active: true, continuation: true };
  if (_lastCompleted && Date.now() - _lastCompleted.end <= 1000) {
    const { name, start, dur, cpuMs } = _lastCompleted;
    // Say so, loudly, when the duration is a stall rather than a cost — else the next reader optimizes nanoseconds.
    const tag = isOffCpuSpan(dur, cpuMs)
      ? `(last completed, OFF-CPU ${cpuMs}ms cpu of ${dur}ms — stalled, not slow)`
      : '(last completed)';
    return {
      name: `${name} ${tag}`,
      start,
      offCpu: isOffCpuSpan(dur, cpuMs),
      cpuMs,
      active: false,
      completed: true,
    };
  }
  return null;
}

function getActiveOpName() {
  if (_current?.name) return String(_current.name);
  const continuation = _als?.getStore?.();
  return continuation?.name ? String(continuation.name) : '';
}

function runOutsideAttributionForTests(fn) { return _als ? _als.exit(fn) : fn(); } // TEST-ONLY: simulates off-main-thread attribution

function getAttributionState() {
  const continuation = _als?.getStore?.();
  return {
    activeAsyncOperation: continuation?.name
      ? { name: String(continuation.name), start: Number(continuation.start) || 0 }
      : null,
    activeSyncSegment: _current?.name
      ? { name: String(_current.name), start: Number(_current.start) || 0 }
      : null,
  };
}

function eventLoopBlockMs(deltaMs, intervalMs = 100) {
  return Math.max(0, Number(deltaMs || 0) - Number(intervalMs || 0));
}

function shouldReportLag(deltaMs, { intervalMs = 100, thresholdMs = 200 } = {}) {
  return eventLoopBlockMs(deltaMs, intervalMs) > thresholdMs;
}

function recordEventLoopLagSample(name, deltaMs, options = {}) {
  const intervalMs = Number(options.intervalMs) || 100;
  const recordThresholdMs = Number(options.recordThresholdMs) || 200;
  const reportThresholdMs = Number(options.reportThresholdMs) || recordThresholdMs;
  const blockedMs = eventLoopBlockMs(deltaMs, intervalMs);
  const recorded = blockedMs >= recordThresholdMs;
  if (recorded) recordEventLoopBlock(name, blockedMs, {
    suspectedSleep: options.suspectedSleep,
    evidence: options.evidence,
  });
  const shouldReport = blockedMs > reportThresholdMs;
  if (shouldReport && typeof options.report === 'function') {
    options.report({ name, blockedMs });
  }
  return { blockedMs, recorded, shouldReport };
}

function eventLoopLagProfileSuffix(options = {}) {
  // The auto-arm branch (armUnknownProfile) was removed with its caller in
  // lib/mainloop-observability.js — only the already-active-profile suffix remains.
  const activeProfilePath = String(options.activeProfilePath || '');
  return activeProfilePath ? ` profile=${activeProfilePath}` : '';
}

// ---------------------------------------------------------------------------------------------
// The watchdog op-stamp slots.
//
// workers/watchdog-worker.js runs on a second thread and reads shared slots [2]/[3] of a 32-byte
// buffer while the main thread is wedged, naming the op from its own opTable. The session host
// already does this for a STATIC table (lib/headless-term-service's setOpStampBuffer + the
// HOST_WATCHDOG_OP_TABLE in lib/host-self-truth-watchdog.js); this server's ops are DYNAMIC
// strings produced here (`broadcast:buildPayloads`, `readPool:postMessage:<op>`, ...), so this
// module interns each name to a small code (lazily, on first sight) and tells the worker once via
// `{ type: 'op-name', code, name }`. lib/mainloop-observability.js wires the buffer + the poster in
// startMainWatchdog() through setWatchdogOpStamp().
//
// Cost when no buffer is attached (every test, every other process, every worker thread): one null
// check per wrapped call. With one: an intern Map.get plus two Atomics loads and two stores.
// ---------------------------------------------------------------------------------------------
const MAX_OPS = 1024;
const OP_STAMP_BYTES = 32;       // four BigInt64 slots: [0]/[1] heartbeat, [2]/[3] the op stamp
let _opStampSlots = null;        // BigInt64Array view of the watchdog's 32-byte shared buffer
let _opPostName = null;          // (code, name) => void — tells the watchdog worker the name
const _opCodeByName = new Map(); // interned name (or its prefix) -> code 1..MAX_OPS
let _opNextCode = 1;

// Attach the watchdog's shared buffer and its name poster; `null` detaches. A DIFFERENT buffer is a
// different watchdog worker whose opTable starts empty, so codes interned against the previous
// buffer are dropped rather than reused — the new worker would never be told them. A buffer too
// small to hold slots [2]/[3] detaches too, rather than throwing out of every wrapped call.
function setWatchdogOpStamp(shared, postOpName) {
  const next = shared && Number(shared.byteLength) >= OP_STAMP_BYTES ? new BigInt64Array(shared) : null;
  const current = _opStampSlots ? _opStampSlots.buffer : null;
  if ((next ? next.buffer : null) !== current) {
    _opCodeByName.clear();
    _opNextCode = 1;
  }
  _opStampSlots = next;
  _opPostName = typeof postOpName === 'function' ? postOpName : null;
}

// The poster is diagnostic only: a throw from it must not escape into the wrapped call it names.
function _postOpName(code, name) {
  if (!_opPostName) return;
  try { _opPostName(code, name); }
  catch { /* expected: op naming is diagnostic-only and must never break the wrapped call */ }
}

// name -> code. Interns on first sight and posts the name once. When the table is full the name's
// prefix before the first ':' is interned instead (so `readPool:postMessage:foo` still resolves to
// `readPool`); if that is new too and there is no room either, 0 ('none') is returned.
function _internOp(name) {
  const key = String(name);
  const hit = _opCodeByName.get(key);
  if (hit !== undefined) return hit;
  if (_opNextCode <= MAX_OPS) {
    const code = _opNextCode;
    _opNextCode += 1;
    _opCodeByName.set(key, code);
    _postOpName(code, key);
    return code;
  }
  const colon = key.indexOf(':');
  const prefix = colon > 0 ? key.slice(0, colon) : key;
  if (prefix === key) return 0;
  const prefixHit = _opCodeByName.get(prefix);
  if (prefixHit !== undefined) return prefixHit;
  if (_opNextCode > MAX_OPS) return 0;
  const code = _opNextCode;
  _opNextCode += 1;
  _opCodeByName.set(prefix, code);
  _postOpName(code, prefix);
  return code;
}

// Save the enclosing span's [2]/[3] and write this span's stamp. Returns null (and makes the exit
// a no-op) when no buffer is attached.
function _opStampEnter(name) {
  const slots = _opStampSlots;
  if (!slots) return null;
  const prev2 = Atomics.load(slots, 2);
  const prev3 = Atomics.load(slots, 3);
  Atomics.store(slots, 2, BigInt(Date.now()));
  Atomics.store(slots, 3, BigInt(_internOp(name)));
  return { slots, prev2, prev3 };
}

// Restore what the enclosing span had stamped, so an inner span leaves the outer span's stamp.
function _opStampExit(stamp) {
  if (!stamp) return;
  Atomics.store(stamp.slots, 2, stamp.prev2);
  Atomics.store(stamp.slots, 3, stamp.prev3);
}

/**
 * Wrap a function so its name is tagged for the duration of each call. Sync functions return
 * synchronously. `_current` covers only the immediate synchronous prefix; AsyncLocalStorage
 * carries an isolated operation name into post-await continuations without a global stale tag.
 *
 * `invoke` also holds the watchdog's op-stamp slots for the SYNCHRONOUS duration of the
 * call (the part that blocks the loop — for an async fn the stamp is released as soon as the
 * prefix returns), restoring the enclosing span's stamp in `finally` so nesting is correct.
 * Both hooks are no-ops when no buffer is attached; see the op-stamp block above.
 */
function wrap(name, fn) {
  return function (...args) {
    const receiver = this;
    const run = () => {
      const prev = _current;
      _current = { name, start: Date.now() };
      const t0 = Date.now();
      const cpu0 = _cpuStart();
      let result;
      try {
        result = fn.apply(receiver, args);
      } catch (e) {
        _current = prev;
        if (_debug && Date.now() - t0 > 100) console.warn(`[perf] ${name} threw after ${Date.now() - t0}ms`);
        throw e;
      }
    // Synchronous-prefix duration: the time fn() ran on the loop before returning. For an
    // async function this is the only part that BLOCKED the event loop — the awaited time
    // afterward is I/O wait, not a block. Recording wall-clock for async spans made the
    // recent-spans trail over-attribute (e.g. an async health tick showed "1243ms" that was
    // mostly network wait, not a freeze). Record the sync prefix so the trail is faithful.
    const syncDur = Date.now() - t0;
    // Promise/thenable: the synchronous prefix is done. Clear the global tag;
    // continuation attribution remains available through the isolated ALS store.
      if (result && typeof result.then === 'function') {
        _current = prev;
        _recordSpan(name, syncDur); // only the sync prefix counts as a loop block
        return result.finally(() => {
          const dur = Date.now() - t0; // wall-clock — for the "(last completed)" attribution only
          if (dur > 100) _lastCompleted = { name, start: t0, end: Date.now(), dur, cpuMs: _cpuMsSince(cpu0) };
          if (_debug && dur > 100) console.warn(`[perf] ${name} took ${dur}ms (incl await)`);
        });
      }
    // Sync: restore immediately and pass through. The whole call blocked the loop.
    const dur = syncDur;
    if (dur > 100) _lastCompleted = { name, start: t0, end: Date.now(), dur, cpuMs: _cpuMsSince(cpu0) };
    _recordSpan(name, dur);
    _current = prev;
    if (_debug && dur > 100) console.warn(`[perf] ${name} took ${dur}ms`);
      return result;
    };
    // The op-stamp pair is written before the body runs and restored after it returns, so a
    // nested wrap() sees the INNER name while it runs and the watchdog sees the outer name again
    // (or 0/0) once the inner call ends. `stamp` is null with no buffer attached — the common case.
    const invoke = () => {
      const stamp = _opStampEnter(name);
      try {
        return run();
      } finally {
        _opStampExit(stamp);
      }
    };
    if (!_als) return invoke();
    return _als.run({ name, start: Date.now() }, invoke);
  };
}

// One place lists every interval, its purpose and
// owner. Rather than thread a new `owner` parameter through the 30+ existing call sites,
// `owner` is captured automatically from the caller's own stack frame (the file that asked
// for the interval IS its owner) — zero call-site churn, and it can never drift stale the
// way a hand-maintained owner string could.
const _namedIntervalRegistry = new Map(); // name -> { name, ms, owner, registeredAt }

function _callerOwner() {
  const stack = new Error().stack || '';
  const lines = stack.split('\n').slice(1);
  for (const line of lines) {
    if (line.includes(`${path.sep}perf-tracker.js`)) continue;
    const m = line.match(/\(([^()]+):\d+:\d+\)\s*$/) || line.match(/at\s+([^\s()]+):\d+:\d+\s*$/);
    if (m && m[1] && !m[1].includes('node:')) return path.basename(m[1]);
  }
  return 'unknown';
}

// Per-timer CPU attribution for
// the main-thread intervals, so a boot-time CPU burn in the 3 s / 30 s / 60 s sweeps can be
// named instead of guessed. Same gate as the read-pool side (CTM_PERF_ATTRIBUTION, on in
// source): when off, nothing is sampled and getTimerCpuStats() is an empty object.
const _timerCpu = new Map(); // name -> { count, userUs, systemUs }; bounded by the named timers
const _perfAttributionOn = () => boolFlag('CTM_PERF_ATTRIBUTION', true);
const _threadCpu = typeof process.threadCpuUsage === 'function'
  ? () => process.threadCpuUsage()
  : () => ({ user: 0, system: 0 });

// Only the SYNCHRONOUS part of a tick is measured: the sample is taken around the fn.apply()
// call and computed in `finally`, so a callback that returns a promise reports the CPU its
// synchronous prefix spent and nothing that happens after it returns. Nothing is awaited here --
// the timer's own behaviour (return value, thrown error, cadence) is unchanged.
function _timedIntervalCallback(key, fn) {
  return function timedIntervalTick(...args) {
    if (!_perfAttributionOn()) return fn.apply(this, args);
    const cpu0 = _threadCpu();
    try {
      return fn.apply(this, args);
    } finally {
      const cpu = _threadCpu();
      const totals = _timerCpu.get(key) || { count: 0, userUs: 0, systemUs: 0 };
      totals.count += 1;
      totals.userUs += Math.max(0, cpu.user - cpu0.user);
      totals.systemUs += Math.max(0, cpu.system - cpu0.system);
      _timerCpu.set(key, totals);
    }
  };
}

// { [timer]: { count, userMs, systemMs } } -- ms rounded to 0.1, summed from µs so repeated
// reads cannot drift. Read by perf-summary (mainTimers.cpuByTimer).
function getTimerCpuStats() {
  if (!_perfAttributionOn()) return {};
  const out = {};
  for (const [name, totals] of _timerCpu) {
    out[name] = {
      count: totals.count,
      userMs: Math.round((totals.userUs / 1000) * 10) / 10,
      systemMs: Math.round((totals.systemUs / 1000) * 10) / 10,
    };
  }
  return out;
}

function namedInterval(name, fn, ms, ...args) {
  if (typeof fn !== 'function') throw new TypeError('namedInterval requires a function');
  const key = String(name || 'timer');
  _namedIntervalRegistry.set(key, { name: key, ms, owner: _callerOwner(), registeredAt: Date.now() });
  return setInterval(_timedIntervalCallback(key, wrap(key, fn)), ms, ...args);
}

// Exposed for GET /api/diagnostics/main-watchdog and tests. A registration-time
// snapshot, not a live "is this timer still running" check — namedInterval() call sites are
// almost all fire-and-forget for the process lifetime (a handful are conditionally created
// once behind an enabled-flag check), so "was ever registered" is the useful signal here.
function listNamedIntervals() {
  return [..._namedIntervalRegistry.values()].map((row) => ({ ...row }));
}

// Back-compat alias — both behave identically now (smart sync/async detection).
const wrapAsync = wrap;

/**
 * Run a synchronous block as a named span and return its result.
 *
 * Why this exists: `wrap()` tags an async function only for its synchronous
 * prefix, then clears the tag at the first `await`. So a heavy synchronous
 * CHUNK that runs *after* an await (a per-row DB loop, a big JSON.parse) is
 * invisible — the event-loop-lag detector fires in a later timer tick and sees
 * `(unknown)`. Wrapping that chunk with `runSync('name', () => {...})` records
 * it into `_lastCompleted`, so `getOp()` can attribute the block within 1s.
 * Use around whole chunks, not per loop iteration (one closure alloc per call).
 */
function runSync(name, fn) {
  return wrap(name, fn)();
}

// Default freeze-probe threshold (ms). A single synchronous span over this bound
// is a user-perceptible stall on a single-threaded server. Overridable per call.
const FREEZE_PROBE_MS = (() => {
  const n = Number(process.env.CTM_FREEZE_PROBE_MS);
  return Number.isFinite(n) && n > 0 ? n : 150;
})();

/**
 * Run a synchronous block as a named span AND emit a one-line `[freeze-probe]`
 * diagnostic when it exceeds a threshold. Builds on runSync() (so the span is
 * still attributed to getOp()), but additionally logs WHY the loop froze with
 * caller-supplied context — turning the next freeze into a self-describing log
 * entry instead of an anonymous `(unknown)` lag block.
 *
 * @param {string} name span name (also the freeze-probe `where`)
 * @param {() => any} fn the synchronous work
 * @param {object} [opts]
 * @param {number} [opts.thresholdMs] override the default threshold
 * @param {() => object} [opts.context] lazily-built context object, only invoked
 *        on the slow path (so the common fast path pays nothing). Keys are logged
 *        as `k=v` pairs.
 */
function runSyncProbed(name, fn, opts = {}) {
  const t0 = Date.now();
  const cpu0 = _cpuStart();
  try {
    return wrap(name, fn)();
  } finally {
    const dur = Date.now() - t0;
    const threshold = Number(opts.thresholdMs) > 0 ? Number(opts.thresholdMs) : FREEZE_PROBE_MS;
    if (dur >= threshold && shouldLogPerf(dur)) {
      let ctxStr = '';
      try {
        const ctx = typeof opts.context === 'function' ? opts.context() : null;
        if (ctx && typeof ctx === 'object') {
          ctxStr = Object.keys(ctx).map((k) => `${k}=${ctx[k]}`).join(' ');
        }
      } catch { /* context build must never break the probe */ }
      // Report the CPU this span actually burned next to its wall time. A probe wrapping trivial
      // work that "blocked 415ms" with 2ms of CPU did not cost 415ms — the thread was stalled
      // under it. Without this, the log invites you to optimize the wrong thing (see getOp).
      const cpuMs = _cpuMsSince(cpu0);
      const cpuStr = cpuMs == null
        ? ''
        : (isOffCpuSpan(dur, cpuMs) ? ` cpu=${cpuMs}ms OFF-CPU(stalled, not slow)` : ` cpu=${cpuMs}ms`);
      // _probeThreadTag distinguishes worker-thread probes ([freeze-probe:worker])
      // from main-loop probes ([freeze-probe]) — a worker import blocking for
      // seconds is off the event loop and must not read as a main-loop freeze.
      // eslint-disable-next-line no-console
      console.warn(`${_probeThreadTag} ${name} blocked ${dur}ms${cpuStr}${ctxStr ? ' ' + ctxStr : ''}`);
    }
  }
}

// A suspended process cannot execute syscalls, so any non-trivial amount of blocking work
// we actually TIMED inside the gap is positive proof it was running. This is the same
// principle as the recentSyncEvidence override below it, fed by the exact cumulative
// counters instead of the span ring -- the ring only admits calls >= 50ms, so a gap built
// out of thousands of sub-millisecond calls leaves it no span to match and the gap falls
// through to "idle CPU ⇒ suspended", which is how our own blocking work gets filed as sleep.
const _SLEEP_TIMED_WORK_FLOOR_MS = 50;

// The MEASURED branch. The watchdog worker is a second thread in this same
// process, and that makes it the only in-process observer that is frozen by a process
// suspension but NOT by a main-thread block. Its own tick lateness therefore separates the
// two cases the counters above can only guess at:
//   * the worker has not ticked since gapStart + 2 ticks → it was frozen too → the whole
//     process was suspended (macOS sleep counts through hrtime, so only thread lateness
//     can tell this apart from a main thread blocked in a syscall).
//   * its own suspension interval covers at least half the gap → same conclusion, measured
//     from the interval it wrote down.
//   * otherwise the worker ran on time all the way through the gap → the main thread was
//     blocked while the process was alive: a real freeze, whatever the CPU or timed work
//     says. This is what stops post-wake catch-up work (a few seconds of timed sync/db
//     work inside a 56-93 s restart freeze) from vetoing a genuine freeze, and what stops a
//     lid-open 117 s sleep from being filed as one.
// Callers that pass no `watchdog` (CTM_MAIN_WATCHDOG=0, a watchdog that has not ticked, the
// recordEventLoopBlock() caller) keep today's rule unchanged.
function isSuspectedSleepBlock(blockedMs, options = {}) {
  if (Number(blockedMs) < _SLEEP_BLOCK_MS) return false;
  const watchdog = options.watchdog;
  const watchdogLastTickAt = Number(watchdog && watchdog.lastTickAt);
  if (Number.isFinite(watchdogLastTickAt) && watchdogLastTickAt > 0) {
    const ms = Number(blockedMs);
    const gapStart = Number.isFinite(Number(options.gapStartMs)) ? Number(options.gapStartMs) : Date.now() - ms;
    const intervalMs = Math.max(1, Number(watchdog.intervalMs) || 50);
    if (watchdogLastTickAt <= gapStart + 2 * intervalMs) return true;
    const from = Math.max(0, Number(watchdog.suspendedFrom) || 0);
    const to = Math.max(0, Number(watchdog.suspendedTo) || 0);
    const overlapMs = Math.max(0, Math.min(to, gapStart + ms) - Math.max(from, gapStart));
    if (overlapMs >= 0.5 * ms) return true;
    return false;
  }
  if (options.recentSyncEvidence) return false;
  if (options.idleDuringGap === false) return false;
  const evidence = options.evidence;
  const timedBlockingMs = Math.max(0, Number(evidence?.syncIoMsDelta) || 0)
    + Math.max(0, Number(evidence?.mainDbMsDelta) || 0);
  return timedBlockingMs < _SLEEP_TIMED_WORK_FLOOR_MS;
}

// Current run-queue depth per core, or null if the host cannot report it. >=2 means the
// average runnable thread waits at least as long as it runs — a main-loop block measured
// under that is competing for a core, not necessarily doing work.
function loadPerCore() {
  try {
    const load1 = Number(require('node:os').loadavg()[0]);
    if (!Number.isFinite(load1) || load1 < 0) return null;
    return Math.round(100 * load1 / _hostCores()) / 100;
  } catch { return null; }
}

module.exports = { eventLoopBlockMs, getOp, getActiveOpName, getAttributionState, getRecentSpans, getRecentEventLoopBlocks, eventLoopBlockOverlap, _EVENT_LOOP_BLOCK_RING_MAX, recordCompletedSpan, recordExternalSpan, recordEventLoopBlock, recordEventLoopLagSample, eventLoopLagProfileSuffix, getEventLoopStats, shouldReportLag, wrap, wrapAsync, namedInterval, listNamedIntervals, getTimerCpuStats, runSync, runSyncProbed, isSuspectedSleepBlock, isOffCpuSpan, loadPerCore, setMemoryExtrasProvider, setWatchdogOpStamp, MAX_OPS, hostCores: _hostCores, memoryExtras: _memoryExtras, gcCount: () => _gcCount, gcMs: () => _gcMs, recentSpans: () => _recentSpans, OVERSUBSCRIBED_LOAD_PER_CORE: _OVERSUBSCRIBED_LOAD_PER_CORE, SLEEP_BLOCK_MS: _SLEEP_BLOCK_MS, FREEZE_PROBE_MS, perfLogsEnabled, shouldLogPerf, PERF_CRITICAL_MS, isWorkerThread: _isWorkerThread, MAINLOOP_DESCHED_LOAD, MAINLOOP_DESCHED_INVOLCTX, runOutsideAttributionForTests };
