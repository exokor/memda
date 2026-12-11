'use strict';
const S = require('../state');



function _safeString(value, limit = 160) {
  return String(value || '')
    .replace(/\/Users\/[^/\s]+/g, '/Users/<user>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, 'C:\\Users\\<user>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>')
    .slice(0, limit);
}

function _safeContext(value, depth = 0) {
  if (value == null) return value;
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') return _safeString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 10).map((item) => _safeContext(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 20)) {
      out[_safeString(key, 80)] = _safeContext(item, depth + 1);
    }
    return out;
  }
  return _safeString(value);
}

function _freshRuntimeRecent(context, sampleMs) {
  const recent = Array.isArray(context?.runtime_recent) ? context.runtime_recent : [];
  if (!recent.length) return [];
  const now = Date.now();
  const windowMs = Math.max(5000, (Number(sampleMs) || 10000) * 2);
  return recent.filter((op) => {
    const at = Date.parse(op?.at || '');
    return Number.isFinite(at) && now - at >= 0 && now - at <= windowMs;
  });
}

function _summarizeContext(context, sampleMs) {
  if (!context || typeof context !== 'object') return '';
  const parts = [];
  const schedulerActive = Array.isArray(context.scheduler?.active) ? context.scheduler.active : [];
  if (schedulerActive.length) {
    const active = schedulerActive.slice(0, 3).map((job) => {
      const name = _safeString(job.name || job.job || job.id || 'job', 60);
      const age = Number(job.ageMs || job.runtimeMs || job.durationMs || 0);
      return age > 0 ? `${name}@${Math.round(age)}ms` : name;
    });
    parts.push(`scheduler=${active.join(',')}`);
  }
  const runtimeActive = Array.isArray(context.runtime_active) ? context.runtime_active : [];
  if (runtimeActive.length) {
    const active = runtimeActive.slice(0, 3).map((op) => {
      const name = _safeString(op.name || 'operation', 60);
      const age = Number(op.ageMs || 0);
      return age > 0 ? `${name}@${Math.round(age)}ms` : name;
    });
    parts.push(`runtime=${active.join(',')}`);
  }
  const runtimeRecent = _freshRuntimeRecent(context, sampleMs);
  if (runtimeRecent.length) {
    const recent = runtimeRecent.slice(-3).map((op) => {
      const name = _safeString(op.name || 'operation', 60);
      const duration = Number(op.durationMs || 0);
      return duration > 0 ? `${name}:${Math.round(duration)}ms` : name;
    });
    parts.push(`recent=${recent.join(',')}`);
  }
  const pool = context.worker_pool;
  if (pool && typeof pool === 'object') {
    const busy = Number(pool.busy ?? pool.busyCount);
    const size = Number(pool.size ?? pool.maxWorkers ?? pool.concurrency);
    const queued = Number(pool.queued ?? pool.queueDepth ?? pool.queuedOrRunning);
    const poolBits = [];
    if (Number.isFinite(busy) && Number.isFinite(size)) poolBits.push(`${busy}/${size} busy`);
    if (Number.isFinite(queued)) poolBits.push(`${queued} queued`);
    if (poolBits.length) parts.push(`workers=${poolBits.join(',')}`);
  }
  return parts.join('; ').slice(0, 360);
}

function _processContext() {
  return {
    pid: process.pid,
    thread: S.isMainThread ? 'main' : `worker:${S.threadId}`,
    role: _safeString(
      process.env.MEMDA_PROCESS_ROLE
        || process.env.CTM_PROCESS_ROLE
        || 'primary',
      80
    ),
  };
}

function _resourceSample(context) {
  const nowNs = process.hrtime.bigint();
  const cpu = S._previousCpu ? process.cpuUsage(S._previousCpu) : { user: 0, system: 0 };
  const wallMicros = S._previousWallNs ? Number(nowNs - S._previousWallNs) / 1000 : S._sampleMs * 1000;
  S._previousCpu = process.cpuUsage();
  S._previousWallNs = nowNs;
  const processRatio = wallMicros > 0 ? (Number(cpu.user) + Number(cpu.system)) / wallMicros : 0;
  const processMs = (Number(cpu.user) + Number(cpu.system)) / 1000;
  const workerMicros = Number(context?.worker_pool?.cpu_delta_micros);
  const workerRatio = Number.isFinite(workerMicros) && wallMicros > 0 ? workerMicros / wallMicros : null;
  const workerActive = Number(context?.worker_pool?.busy ?? context?.worker_pool?.busyCount ?? 0) > 0;
  const mainRatio = workerRatio != null
    ? Math.max(0, processRatio - workerRatio)
    : (workerActive ? null : processRatio);
  const elu = S.performance.eventLoopUtilization(S._previousElu || undefined);
  S._previousElu = S.performance.eventLoopUtilization();
  const memory = process.memoryUsage();
  return {
    cpu: {
      processRatio,
      processMs,
      workerRatio,
      mainRatio,
      process_ratio: Math.round(processRatio * 1000) / 1000,
      process_ms: Math.round(processMs * 10) / 10,
      worker_ratio: workerRatio == null ? null : Math.round(workerRatio * 1000) / 1000,
      main_ratio: mainRatio == null ? null : Math.round(mainRatio * 1000) / 1000,
    },
    elu: {
      utilization: Number(elu.utilization) || 0,
      active_ms: Math.round((Number(elu.active) || 0) * 10) / 10,
      idle_ms: Math.round((Number(elu.idle) || 0) * 10) / 10,
    },
    gc: { ...S._gcWindow },
    memory: {
      rss_bytes: Number(memory.rss) || 0,
      heap_used_bytes: Number(memory.heapUsed) || 0,
      heap_total_bytes: Number(memory.heapTotal) || 0,
      external_bytes: Number(memory.external) || 0,
      array_buffers_bytes: Number(memory.arrayBuffers) || 0,
    },
  };
}

function isRunning() {
  return S._histogram != null;
}

/**
 * Start monitoring. Idempotent.
 * @param {object} opts
 * @param {number} [opts.resolutionMs=20]      sampling resolution
 * @param {number} [opts.sampleMs=1000]        one-second forensic rollups
 * @param {number} [opts.incidentThresholdMs=100] retain forensic incidents
 * @param {number} [opts.warnThresholdMs=200]  log user-visible stalls
 * @param {function} [opts.onWarn]             called as ({ maxMs, meanMs, p99Ms }) on a warning
 * @param {function} [opts.getContext]         returns scheduler/runtime context for attribution
 * @param {function} [opts.log=console.warn]   where warnings are written
 */
function start(opts = {}) {
  if (opts.force !== true && !S.eventLoopMonitorEnabled()) return false;
  if (S._histogram) return; // already running
  const resolution = Math.max(1, Number(opts.resolutionMs) || 20);
  const sampleMs = Math.max(1000, Number(opts.sampleMs) || 1000);
  const incidentThresholdMs = Math.max(50, Number(opts.incidentThresholdMs) || 100);
  const warnThresholdMs = Math.max(50, Number(opts.warnThresholdMs) || 200);
  const histogramFactory = typeof opts.histogramFactory === 'function' ? opts.histogramFactory : S.monitorEventLoopDelay;
  const schedule = typeof opts.schedule === 'function' ? opts.schedule : setInterval; S._clearTimer = typeof opts.clear === 'function' ? opts.clear : clearInterval;
  const log = typeof opts.log === 'function' ? opts.log : console.warn;
  S._onWarn = typeof opts.onWarn === 'function' ? opts.onWarn : null;
  S._getContext = typeof opts.getContext === 'function' ? opts.getContext : null;
  S._profileRecorder = opts.profileRecorder && typeof opts.profileRecorder.captureIncident === 'function'
    ? opts.profileRecorder
    : null;
  S._resourceSampler = typeof opts.resourceSampler === 'function' ? opts.resourceSampler : null;
  S._sampleMs = sampleMs;
  S._previousCpu = process.cpuUsage();
  S._previousWallNs = process.hrtime.bigint();
  S._previousElu = S.performance.eventLoopUtilization();
  S._gcWindow = { durationMs: 0, kind: null, count: 0 };
  S._samples = [];
  try {
    S._gcObserver = new S.PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        S._gcWindow.durationMs += Number(entry.duration) || 0;
        S._gcWindow.kind = entry.detail?.kind ?? entry.kind ?? S._gcWindow.kind;
        S._gcWindow.count += 1;
      }
    });
    S._gcObserver.observe({ entryTypes: ['gc'] });
  } catch { S._gcObserver = null; }

  S._histogram = histogramFactory({ resolution });
  S._histogram.enable();
  S._timer = schedule(() => {
    const maxMs = S._ms(S._histogram.max);
    const meanMs = S._ms(S._histogram.mean);
    let p99Ms = 0;
    try {
      p99Ms = S._ms(S._histogram.percentile(99));
    } catch {
      /* expected: IntervalHistogram.percentile() throws when the histogram recorded no
         samples in this window (nothing ran between resets); p99Ms keeps its 0 initializer,
         which is what a delay-free window means to every consumer of the rollup */
    }
    if (maxMs > S._peakMs) S._peakMs = maxMs;

    let context = null;
    if (S._getContext) {
      // Pass this tick's actual measurement window (sampleMs) through
      // to the context builder so foreground-op attribution (main_sync_db /
      // main_sync_io) can use the REAL overlap between the op and this
      // window instead of an unrelated fixed 15s guess — see agent.js's
      // getContext() and foreground-contract.js's snapshot({ windowMs }).
      try {
        context = _safeContext(S._getContext(sampleMs));
      } catch {
        /* expected: the injected context builder (agent.js getContext) reads live subsystem
           state and throws when a subsystem it queries is torn down mid-sample; context stays
           null and the rollup/incident is recorded unattributed (classification 'unknown') */
      }
    }
    let resources;
    try { resources = S._resourceSampler ? S._resourceSampler(context) : _resourceSample(context); }
    catch { resources = _resourceSample(context); }
    const rollup = {
      at: new Date().toISOString(),
      max_ms: maxMs,
      mean_ms: meanMs,
      p99_ms: p99Ms,
      cpu: resources.cpu,
      elu: resources.elu,
      gc: resources.gc,
      memory: resources.memory,
    };
    S._samples.push(rollup);
    if (S._samples.length > 600) S._samples.splice(0, S._samples.length - 600);

    if (maxMs >= incidentThresholdMs) {
      const contextSummary = _summarizeContext(context, sampleMs);
      const causal = S.classifyIncident({
        delayMs: maxMs,
        context,
        cpu: resources.cpu,
        elu: resources.elu,
        gc: resources.gc,
        foreground: context?.foreground,
      });
      const processInfo = _processContext();
      const observation = {
        at: new Date().toISOString(),
        maxMs,
        meanMs,
        p99Ms,
        context,
        context_summary: contextSummary,
        classification: causal.classification,
        evidence: causal.evidence,
        overlap: causal.overlap,
        attribution: {
          attributed: causal.classification !== 'unknown',
          source: causal.classification,
          ...causal.overlap,
        },
        metrics: {
          cpu: resources.cpu,
          elu: resources.elu,
          gc: resources.gc,
          memory: resources.memory,
        },
        process: processInfo,
      };
      const incident = S._incidents.record({
        delayMs: maxMs,
        classification: causal.classification,
        evidence: causal.evidence,
        overlap: causal.overlap,
        metrics: observation.metrics,
        context,
      });
      try {
        require('../../incident-log').getIncidentLog().record(incident);
      } catch (error) {
        S.errorSink.report('event-loop-monitor', 'incident-log-record', error);
      }
      if (S._profileRecorder && maxMs >= 500) {
        Promise.resolve(S._profileRecorder.captureIncident(incident)).catch((error) => {
          S.errorSink.report('event-loop-monitor', 'incident-profile-capture', error);
        });
      }
      observation.incident_id = incident.id;
      if (maxMs >= warnThresholdMs) {
        S._lastWarn = observation;
        const processSummary = `; class=${causal.classification} pid=${processInfo.pid} role=${processInfo.role} thread=${processInfo.thread}`;
        log(`[memda] event loop delayed up to ${maxMs}ms in the last ${Math.round(sampleMs / 1000)}s (mean ${meanMs}ms, p99 ${p99Ms}ms)${contextSummary ? `; overlap: ${contextSummary}` : ''}${processSummary}`);
        if (S._onWarn) {
          try {
            S._onWarn({ ...S._lastWarn, contextSummary });
          } catch (error) {
            S.errorSink.report('event-loop-monitor', 'warn-hook', error);
          }
        }
      }
    }
    S._gcWindow = { durationMs: 0, kind: null, count: 0 };
    S._histogram.reset();
  }, sampleMs);
  S._timer.unref?.();
  return true;
}
exports._safeString = _safeString;
exports._safeContext = _safeContext;
exports._freshRuntimeRecent = _freshRuntimeRecent;
exports._summarizeContext = _summarizeContext;
exports._processContext = _processContext;
exports._resourceSample = _resourceSample;
exports.isRunning = isRunning;
exports.start = start;
