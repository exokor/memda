'use strict';
const S = require('../state');



/** Cheap snapshot for a health endpoint. Safe to call when not running. */
function stats(options = {}) {
  if (!S._histogram) return { enabled: false };
  let p99Ms = 0;
  try {
    p99Ms = S._ms(S._histogram.percentile(99));
  } catch {
    /* expected: IntervalHistogram.percentile() throws on a histogram with zero recorded
       samples (stats() called inside a window that saw no ticks); p99_ms is reported as 0 */
  }
  const summarySamples = S._samples.slice(-10);
  const compact = options.compact === true;
  const result = {
    enabled: true,
    // Current window (reset every sampleMs):
    mean_ms: S._ms(S._histogram.mean),
    max_ms: S._ms(S._histogram.max),
    p99_ms: p99Ms,
    // Worst spell since boot, and the last threshold breach:
    peak_ms: S._peakMs,
    last_warning: compact && S._lastWarn ? {
      at: S._lastWarn.at,
      maxMs: S._lastWarn.maxMs,
      meanMs: S._lastWarn.meanMs,
      p99Ms: S._lastWarn.p99Ms,
      classification: S._lastWarn.classification,
      incident_id: S._lastWarn.incident_id,
    } : S._lastWarn,
    summary_10s: {
      samples: summarySamples.length,
      max_ms: summarySamples.reduce((max, sample) => Math.max(max, Number(sample.max_ms) || 0), 0),
      p99_ms: summarySamples.reduce((max, sample) => Math.max(max, Number(sample.p99_ms) || 0), 0),
      process_cpu_ratio: summarySamples.length
        ? Math.round((summarySamples.reduce((sum, sample) => sum + (Number(sample.cpu?.process_ratio) || 0), 0) / summarySamples.length) * 1000) / 1000
        : 0,
    },
    incidents: S._incidents.snapshot({ compact }),
    cpu_profiler: S._profileRecorder?.getStatus?.() || { enabled: false },
  };
  if (compact) {
    if (S._samples.length) result.latest_sample = S._samples[S._samples.length - 1];
  } else {
    result.samples = S._samples.slice(-60);
  }
  return result;
}

function recordExternalIncident(event = {}) {
  const delayMs = Math.max(0, Number(event.lateness_ms ?? event.delay_ms ?? event.delayMs) || 0);
  if (delayMs > S._peakMs) S._peakMs = delayMs;
  const incident = S._incidents.record({
    delayMs,
    classification: 'unknown',
    evidence: ['external_watchdog:main_heartbeat_late'],
    metrics: {
      watcher_pid: Number(event.watcher_pid) || null,
      sequence: Number(event.sequence) || null,
      last_heartbeat_at: event.last_heartbeat_at || null,
    },
  });
  try {
    const recorded = require('../../incident-log').getIncidentLog().record(incident);
    if (recorded === false) {
      const error = new Error('Incident log rejected the event because it is closed or full');
      error.code = 'MEMDA_INCIDENT_LOG_DROPPED';
      S.errorSink.report('event-loop-monitor', 'stall-incident-record', error);
    }
  } catch (error) {
    S.errorSink.report('event-loop-monitor', 'stall-incident-record', error);
  }
  return incident;
}
function stop() {
  if (S._timer) { S._clearTimer(S._timer); S._timer = null; S._clearTimer = clearInterval; }
  if (S._histogram) {
    try {
      S._histogram.disable();
    } catch {
      /* expected: IntervalHistogram.disable() throws when the histogram is already disabled
         (stop() called twice, or after a failed start); the handle is dropped either way */
    }
    S._histogram = null;
  }
  if (S._gcObserver) {
    try {
      S._gcObserver.disconnect();
    } catch {
      /* expected: PerformanceObserver.disconnect() throws if the observer never successfully
         observed (gc entry type unsupported on this runtime); the handle is dropped either way */
    }
    S._gcObserver = null;
  }
  S._onWarn = null;
  S._getContext = null;
  S._profileRecorder = null;
  S._resourceSampler = null;
  S._previousCpu = null;
  S._previousWallNs = null;
  S._previousElu = null;
  S._samples = [];
  S._incidents.reset({ generation: `${process.pid}-${Date.now()}` });
}
exports.stats = stats;
exports.recordExternalIncident = recordExternalIncident;
exports.stop = stop;
