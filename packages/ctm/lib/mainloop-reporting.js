'use strict';

// The test-reach hub split: the
// event-loop block-evidence readers moved out of lib/perf-tracker.js. They were the ONLY
// users of lib/mainloop-block-coverage.js and lib/mainloop-counter-scope.js inside
// perf-tracker, so moving them here lets perf-tracker drop both requires and both pure
// measurement modules stop being reached by perf-tracker's very large importer set.
//
// The three bodies below are byte-identical to the ones perf-tracker used to export; the
// only edits are that process state it owned (the GC counters, the span ring, the memory-
// extras provider, the host-core cache and the descheduling thresholds) is read back through
// perf-tracker's getters. The dependency is deliberately ONE-WAY: perf-tracker must never
// require this module, or the hub this split removed would re-form.

const {
  memoryExtras: _memoryExtras,
  gcCount: _gcCount,
  gcMs: _gcMs,
  recentSpans: _recentSpans,
  hostCores: _hostCores,
  OVERSUBSCRIBED_LOAD_PER_CORE: _OVERSUBSCRIBED_LOAD_PER_CORE,
  MAINLOOP_DESCHED_LOAD,
  MAINLOOP_DESCHED_INVOLCTX,
} = require('./perf-tracker');
const { positiveDelta: _positiveDelta, counterScopes } = require('./mainloop-counter-scope');
const { selectBlockCoverage, syncIoCumulative } = require('./mainloop-block-coverage');

function buildEventLoopBlockEvidence(previous = {}, current = {}, options = {}) {
  const blockedMs = Math.max(1, Number(options.blockedMs) || 1);
  // The watchdog worker's own measured suspension
  // overlap. It is the one observation a suspended process cannot fake — the worker thread
  // keeps ticking on its own scheduler while the whole process is frozen — so when most of
  // the block is suspension, that is the label, not an inference from CPU or run queue.
  const suspendedMs = Math.max(0, Number(options.suspendedMs) || 0);
  const mainThreadCpuMs = Math.max(0, Number(options.mainThreadCpuDeltaMs ?? options.cpuDeltaMs) || 0);
  const processCpuMs = Math.max(0, Number(options.processCpuDeltaMs ?? options.cpuDeltaMs) || 0);
  let memory = options.memory;
  if (!memory) {
    try { memory = process.memoryUsage(); } catch { memory = {}; }
  }
  let host = options.host;
  if (!host) {
    try {
      const os = require('node:os');
      host = { freeBytes: os.freemem(), totalBytes: os.totalmem(), loadAvg: os.loadavg() };
    } catch { host = {}; }
  }
  const hostFreeBytes = Math.max(0, Number(host.freeBytes) || 0);
  const hostTotalBytes = Math.max(0, Number(host.totalBytes) || 0);
  const freePagesPct = hostTotalBytes > 0 ? Math.round(1000 * hostFreeBytes / hostTotalBytes) / 10 : null;
  // Run-queue depth per core. Unlike free pages, load average IS meaningful here: it counts
  // threads that are runnable (or in uninterruptible I/O), so >1x cores means someone waits.
  const load1 = Array.isArray(host.loadAvg) ? Number(host.loadAvg[0]) : NaN;
  const cores = Math.max(1, Number(host.cores) || _hostCores());
  const loadPerCore = Number.isFinite(load1) && load1 >= 0
    ? Math.round(100 * load1 / cores) / 100
    : null;
  const gcMsDelta = Math.round(_positiveDelta(current, previous, 'gcMs'));
  const majorPageFaultDelta = _positiveDelta(current, previous, 'majorPageFault');
  const involuntaryContextSwitchDelta = _positiveDelta(current, previous, 'involuntaryContextSwitches');
  const mainThreadCpuPct = Math.round(1000 * mainThreadCpuMs / blockedMs) / 10;
  const processCpuPct = Math.round(1000 * processCpuMs / blockedMs) / 10;
  const syncEvidence = options.activeSyncEvidence || options.recentSyncEvidence;
  // This is a signal ranking, not a causal claim. Process CPU includes workers.
  //
  // There is deliberately no free-page signal. `os.freemem()` counts only wholly
  // free pages, so on macOS it sits near zero whenever the OS is using RAM as
  // cache — i.e. almost always, on a healthy machine. Worse, such a branch could
  // only be reached with majorPageFaultDelta === 0 (memory-paging outranks it),
  // and a block that took no major fault did not stall on memory. It could only
  // ever mislabel. `memory-paging` is the honest memory signal; blocks with no
  // paging and no CPU are `off-cpu` (waiting), which is what they are.
  //
  // The rung below
  // `main_cpu` is `off-cpu`, NOT `host-oversubscribed`. A block under 50% main-thread CPU on a deep
  // run queue was waiting, not computing — and the run queue is a 1-minute average a 200ms block
  // cannot be pinned to, so naming it `host-oversubscribed` was a verdict dressed as a cause. The
  // oversubscription is still carried in evidence as `loadPerCore`; the label stops pointing at load.
  // Fall-through default: only claim `main_descheduled` when there is actual host
  // evidence of descheduling (oversubscribed run queue or a real jump in involuntary
  // context switches). Otherwise the block is honestly `off-cpu` (we don't know why it ran off-CPU).
  //
  // `syncIoMsDelta` is the exact time this block spent inside synchronous fs syscalls. It
  // outranks every inferential host signal because it is not an inference: the time is
  // accounted for, in calls we issued. The 50ms floor is the one every other signal uses.
  const syncIoMsDelta = Math.round(_positiveDelta(current, previous, 'syncIoMs'));
  const syncIoCallsDelta = _positiveDelta(current, previous, 'syncIoCalls');
  const syncIoPct = Math.round(1000 * syncIoMsDelta / blockedMs) / 10;
  const mainDbMsDelta = Math.round(_positiveDelta(current, previous, 'mainDbMs'));
  const mainDbCallsDelta = _positiveDelta(current, previous, 'mainDbCalls');
  const syncIoDominates = syncIoMsDelta + mainDbMsDelta >= Math.max(50, blockedMs * 0.5);
  // The residue. GC is main-thread CPU, so it is already inside mainThreadCpuMs; what is
  // left after the blocking calls we actually timed is the part still not understood.
  const offCpuMs = Math.max(0, Math.round(blockedMs - mainThreadCpuMs));
  const offCpuUnexplainedMs = Math.max(0, offCpuMs - syncIoMsDelta - mainDbMsDelta);
  const offCpuUnexplainedPct = Math.round(1000 * offCpuUnexplainedMs / blockedMs) / 10;
  let signal = (loadPerCore !== null && loadPerCore >= MAINLOOP_DESCHED_LOAD)
    || involuntaryContextSwitchDelta >= MAINLOOP_DESCHED_INVOLCTX
    ? 'main_descheduled'
    : 'off-cpu';
  if (syncEvidence || syncIoDominates) signal = 'main_sync_wait';
  else if (gcMsDelta >= Math.max(50, blockedMs * 0.25)) signal = 'gc';
  else if (majorPageFaultDelta > 0) signal = 'memory-paging';
  else if (mainThreadCpuPct >= 50) signal = 'main_cpu';
  else if (loadPerCore !== null && loadPerCore >= _OVERSUBSCRIBED_LOAD_PER_CORE) signal = 'off-cpu';

  // The watchdog's measured suspension beats every inferential host signal. A
  // system sleep or task_suspend freezes the whole process, so CPU, sync-I/O and run-queue
  // evidence all read "nothing ran" and the honest label is the suspension itself. The
  // 1000 ms floor keeps a short tick stall from being restated as machine sleep, and the
  // 50% majority keeps a suspension that merely overlapped a real block from relabelling it.
  if (blockedMs >= 1000 && suspendedMs >= 0.5 * blockedMs) signal = 'process-suspended';

  return {
    signal,
    // Append the sampler's last per-worker/zstd numbers (null/absent provider adds nothing) so
    // the [perf-lag] memory line and recorded evidence carry them alongside the main-isolate figures.
    ...(_memoryExtras() || {}),
    // Counter scopes (resourceUsageScope + cpuScope): additive; compatibility fields unchanged.
    ...counterScopes(options),
    // Keep cpuMs/cpuPct as compatibility aliases, but they now mean main-thread CPU.
    cpuMs: Math.round(mainThreadCpuMs),
    cpuPct: mainThreadCpuPct,
    mainThreadCpuMs: Math.round(mainThreadCpuMs),
    mainThreadCpuPct,
    processCpuMs: Math.round(processCpuMs),
    processCpuPct,
    rssBytes: Math.max(0, Number(memory.rss ?? current.rssBytes) || 0),
    rssDeltaBytes: (Number(current.rssBytes) || 0) - (Number(previous.rssBytes) || 0),
    heapUsedBytes: Math.max(0, Number(memory.heapUsed) || 0),
    heapTotalBytes: Math.max(0, Number(memory.heapTotal) || 0),
    externalBytes: Math.max(0, Number(memory.external) || 0),
    arrayBuffersBytes: Math.max(0, Number(memory.arrayBuffers) || 0),
    gcCountDelta: _positiveDelta(current, previous, 'gcCount'),
    gcMsDelta,
    minorPageFaultDelta: _positiveDelta(current, previous, 'minorPageFault'),
    majorPageFaultDelta,
    fsReadDelta: _positiveDelta(current, previous, 'fsRead'),
    fsWriteDelta: _positiveDelta(current, previous, 'fsWrite'),
    voluntaryContextSwitchDelta: _positiveDelta(current, previous, 'voluntaryContextSwitches'),
    involuntaryContextSwitchDelta,
    syncIoMsDelta,
    syncIoCallsDelta,
    syncIoPct,
    mainDbMsDelta,
    mainDbCallsDelta,
    offCpuMs,
    offCpuUnexplainedMs,
    offCpuUnexplainedPct,
    // The measured suspension this verdict was made from (0 when nothing was measured).
    suspendedMs,
    hostFreeBytes,
    hostTotalBytes,
    freePagesPct,
    hostCores: cores,
    loadPerCore,
    loadAvg: Array.isArray(host.loadAvg) ? host.loadAvg.slice(0, 3).map((n) => Math.round(Number(n) * 10) / 10) : [],
    syncSpan: syncEvidence
      ? {
          name: String(syncEvidence.name || '').slice(0, 120),
          dur: Math.round(Number(syncEvidence.dur) || 0),
          ...(Number.isFinite(Number(syncEvidence.overlapMs))
            ? { overlapMs: Math.round(Number(syncEvidence.overlapMs)) }
            : {}),
          ...(syncEvidence.owner ? { owner: String(syncEvidence.owner).slice(0, 120) } : {}),
          ...(syncEvidence.sqlFingerprint
            ? { sqlFingerprint: String(syncEvidence.sqlFingerprint).replace(/\s+/g, ' ').trim().slice(0, 200) }
            : {}),
        }
      : null,
  };
}

function captureEventLoopEvidenceBaseline() {
  try {
    const usage = process.resourceUsage();
    const threadCpu = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : null;
    const processCpu = process.cpuUsage();
    const rssBytes = typeof process.memoryUsage.rss === 'function'
      ? process.memoryUsage.rss()
      : process.memoryUsage().rss;
    return {
      rssBytes: Math.max(0, Number(rssBytes) || 0),
      mainThreadCpuMicros: threadCpu
        ? Math.max(0, Number(threadCpu.user) || 0) + Math.max(0, Number(threadCpu.system) || 0)
        : 0,
      processCpuMicros: Math.max(0, Number(processCpu.user) || 0) + Math.max(0, Number(processCpu.system) || 0),
      gcCount: _gcCount(),
      gcMs: _gcMs(),
      minorPageFault: Math.max(0, Number(usage.minorPageFault) || 0),
      majorPageFault: Math.max(0, Number(usage.majorPageFault) || 0),
      fsRead: Math.max(0, Number(usage.fsRead) || 0),
      fsWrite: Math.max(0, Number(usage.fsWrite) || 0),
      voluntaryContextSwitches: Math.max(0, Number(usage.voluntaryContextSwitches) || 0),
      involuntaryContextSwitches: Math.max(0, Number(usage.involuntaryContextSwitches) || 0),
      ...syncIoCumulative(),
    };
  } catch {
    return { gcCount: _gcCount(), gcMs: _gcMs(), ...syncIoCumulative() };
  }
}

// A single event-loop "block" at or above this bound is almost certainly a
// process-suspension / laptop-sleep wall-clock gap, not real synchronous work:
// a single-threaded JS server cannot stay busy for 20s+ without the user
// reporting a total hang (and launchd KeepAlive would restart it). The rolling
// stats already bucket these into suspectedSleep (recordEventLoopBlock returns
// early); this predicate lets the console emitter suppress them too so a real
// multi-second freeze isn't drowned out by 140s/900s sleep gaps.
function findRecentSynchronousBlockEvidence(blockedMs, options = {}) {
  const ms = Math.max(0, Number(blockedMs) || 0);
  if (ms < 1) return null;
  const minCoverageRatio = Math.min(1, Math.max(0.1, Number(options.minCoverageRatio) || 0.5));
  const blockEnd = Number.isFinite(Number(options.blockEndMs)) ? Number(options.blockEndMs) : Date.now();
  const blockStart = Number.isFinite(Number(options.blockStartMs))
    ? Number(options.blockStartMs)
    : blockEnd - ms;
  const minOverlap = Math.max(50, ms * minCoverageRatio);
  return selectBlockCoverage(_recentSpans(), { blockStart, blockEnd, minOverlap });
}

module.exports = { buildEventLoopBlockEvidence, captureEventLoopEvidenceBaseline, findRecentSynchronousBlockEvidence };
