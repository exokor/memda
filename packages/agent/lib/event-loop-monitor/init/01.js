'use strict';
const S = require('../state');
const safeString = require('../parts/01-safe-string');
const pstats = require('../parts/02-stats');
const NS_PER_MS = 1e6;



S.errorSink = require('../../error-sink');

// Event-loop delay monitor.
//
// Memda is single-threaded and uses synchronous better-sqlite3, so a heavy query can
// block the whole event loop (HTTP included) for seconds. When that happens the daemon
// looks "running" to a supervisor while every request times out.
//
// This wraps perf_hooks.monitorEventLoopDelay (a libuv-level histogram of how late timers
// fire vs. schedule — i.e. how long the loop was blocked) and:
//   - logs a warning whenever a single blocking spell in the window exceeds a threshold,
//   - tracks the worst spell seen since boot,
//   - exposes a cheap stats snapshot for a health endpoint.
//
// All timers are unref'd so the monitor never keeps the process alive.

{ const __split_t = require('perf_hooks'); S.monitorEventLoopDelay = __split_t.monitorEventLoopDelay; S.performance = __split_t.performance; S.PerformanceObserver = __split_t.PerformanceObserver; }
{ const __split_t = require('worker_threads'); S.isMainThread = __split_t.isMainThread; S.threadId = __split_t.threadId; }
{ const __split_t = require('../../diagnostics-flags'); S.eventLoopMonitorEnabled = __split_t.eventLoopMonitorEnabled; }
{ const __split_t = require('../../performance-incidents'); S.PerformanceIncidentStore = __split_t.PerformanceIncidentStore; S.classifyIncident = __split_t.classifyIncident; }

S._histogram = null;
S._timer = null, S._clearTimer = clearInterval;
S._peakMs = 0;
S._lastWarn = null;
S._onWarn = null;
S._getContext = null;
S._profileRecorder = null;
S._resourceSampler = null;
S._gcObserver = null;
S._gcWindow = { durationMs: 0, kind: null, count: 0 };
S._previousCpu = null;
S._previousWallNs = null;
S._previousElu = null;
S._sampleMs = 1000;
S._samples = [];
S._incidents = new S.PerformanceIncidentStore({
  limit: Number(process.env.MEMDA_PERF_INCIDENT_LIMIT) || 256,
  generation: process.env.MEMDA_BOOT_GENERATION || `${process.pid}-${Date.now()}`,
});


S._ms = (ns) => Math.round((Number(ns) || 0) / NS_PER_MS);

S.__module.exports = { start: safeString.start, stop: pstats.stop, stats: pstats.stats, isRunning: safeString.isRunning, recordExternalIncident: pstats.recordExternalIncident };