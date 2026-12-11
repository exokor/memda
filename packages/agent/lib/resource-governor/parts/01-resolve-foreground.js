'use strict';
const S = require('../state');
const { boolFlag } = require('../../env-flags');

// The default pressure sample is recomputed on every
// admit() (process.memoryUsage, the event-loop histogram, the owner/read-pool worker status).
// During a burst of admissions that is real main-thread work the governor does not need: the
// signals it drives (RSS, event-loop delay, ELU, queue depth) do not move meaningfully inside a
// second. Sample at most once per second, behind MEMDA_GOVERNOR_PRESSURE_CACHE (default ON);
// flag off restores today's per-call recompute.
const PRESSURE_CACHE_MS = 1000;
let _pressureCache = null;      // { at:number, value:object } | null
let _pressureSampleCount = 0;   // underlying (uncached) samples, for the test



/**
 * Default-ON in source (hard project rule): only an explicit '0' disables.
 * Distinct from CTM's own CTM_FOREGROUND_SIGNAL flag (server.js caller side)
 * — this is the governor-side gate, checked here so the admission rule can be
 * disabled/tested independent of the CTM caller.
 */
function resolveForegroundSignalEnabled(env = process.env) {
  return env.MEMDA_FOREGROUND_SIGNAL !== '0' && env.CTM_FOREGROUND_SIGNAL !== '0';
}

function _envBytes(env, name, fallback) {
  const value = Number(env?.[name]);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

function _level(value) {
  return Object.hasOwn(S.LEVEL_ORDER, value) ? value : 'ok';
}

function _maxLevel(...levels) {
  return levels.map(_level).reduce((highest, level) => (
    S.LEVEL_ORDER[level] > S.LEVEL_ORDER[highest] ? level : highest
  ), 'ok');
}

function _defaultPressure(runtimeStatusProvider) {
  if (boolFlag('MEMDA_GOVERNOR_PRESSURE_CACHE', true)
      && _pressureCache && (Date.now() - _pressureCache.at) < PRESSURE_CACHE_MS) {
    return _pressureCache.value;
  }
  const memory = process.memoryUsage();
  let eventLoop = { enabled: false };
  let owner = {};
  let query = {};
  let runtime = {};
  try {
    eventLoop = S.eventLoopMonitor.stats({ compact: true });
  } catch {
    /* expected: stats() reads a perf_hooks histogram that throws when it recorded no samples;
       eventLoop keeps its { enabled:false } initializer, so eventLoopP99Ms/elu read 0 and the
       delay signal simply does not contribute to this level decision */
  }
  try {
    owner = S.brainOwnerWorkerClient.getSharedBrainOwnerClient()?.getStatus?.({ compact: true }) || {};
  } catch {
    /* expected: the brain-owner worker does not exist in every process (CLI, children), so the
       client accessor throws; owner stays {} and its RSS contributes 0 to childRssBytes */
  }
  try {
    query = S.brainReadPoolClient.getSharedBrainReadPoolClient()?.getStatus?.({ compact: true }) || {};
  } catch {
    /* expected: the read pool may not be constructed yet when the governor samples during boot;
       query stays {} and its workers contribute 0 to childRssBytes */
  }
  try {
    runtime = runtimeStatusProvider?.() || {};
  } catch {
    /* expected: the injected runtime status provider reads the runtime worker pool, which
       throws before the pool exists; runtime stays {} and the db/tool process RSS terms are 0 */
  }
  const latest = eventLoop.latest_sample || null;
  const pressure = {
    mainRssBytes: Number(memory.rss) || 0,
    childRssBytes: (Number(owner.rss_bytes ?? owner.rssBytes ?? owner.heap?.rss_bytes) || 0)
      + (query.workers || []).reduce((sum, worker) => (
      sum + (Number(worker.rss_bytes ?? worker.rssBytes ?? worker.heap?.rss_bytes) || 0)
    ), 0)
      + Object.values(runtime.dbProcesses || {}).reduce((sum, p) => sum + (Number(p?.rss_bytes ?? p?.rssBytes ?? p?.heap?.rss) || 0), 0)
      + (Number(runtime.toolProcess?.rss_bytes ?? runtime.toolProcess?.rssBytes ?? runtime.toolProcess?.heap?.rss) || 0),
    eventLoopP99Ms: Number(eventLoop.p99_ms ?? latest?.p99_ms) || 0,
    elu: Number(latest?.elu?.utilization) || 0,
    processCpuRatio: Number(latest?.cpu?.process_ratio) || 0,
    ownerDepth: Number(owner.pendingClientRequests ?? owner.pending) || 0,
    queryDepth: Number(query.queuedItems) || 0,
  };
  pressure.rssBytes = pressure.mainRssBytes + pressure.childRssBytes;
  _pressureSampleCount += 1;
  _pressureCache = { at: Date.now(), value: pressure };
  return pressure;
}

/** Test seam: clear the sample cache and its counter. */
function _resetPressureCacheForTests() { _pressureCache = null; _pressureSampleCount = 0; }
/** Test seam: how many underlying samples ran, and the cache stamp when one is held. */
function _pressureCacheStats() {
  return { samples: _pressureSampleCount, at: _pressureCache ? _pressureCache.at : null };
}

function _deferred(reason, retryAfterMs, pressure) {
  const error = new Error(`Background work deferred by resource governor: ${reason}`);
  error.code = 'MEMDA_RESOURCE_DEFERRED';
  error.reason = reason;
  error.retryAfterMs = retryAfterMs;
  error.pressure = pressure;
  return error;
}
function getResourceGovernor(options = {}) {
  if (!S.shared) S.shared = new S.ResourceGovernor(options);
  return S.shared;
}
function resetResourceGovernorForTests() { S.shared = null; }
exports.resolveForegroundSignalEnabled = resolveForegroundSignalEnabled;
exports._envBytes = _envBytes;
exports._level = _level;
exports._maxLevel = _maxLevel;
exports._defaultPressure = _defaultPressure;
exports._resetPressureCacheForTests = _resetPressureCacheForTests;
exports._pressureCacheStats = _pressureCacheStats;
exports._deferred = _deferred;
exports.getResourceGovernor = getResourceGovernor;
exports.resetResourceGovernorForTests = resetResourceGovernorForTests;
