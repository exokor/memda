'use strict';

const { createServerMemorySampler } = require('./server-memory-sampler');

function reportProbeFailure(errorSink, stage, error) {
  if (errorSink && typeof errorSink.report === 'function') errorSink.report(stage, error);
}

function serverProcessList({ sessionHostManager, desktopIndex, errorSink, mainPid = process.pid } = {}) {
  const processes = [{ role: 'main', pid: mainPid }];
  try {
    const poolPid = typeof sessionHostManager?._poolPid === 'function' ? sessionHostManager._poolPid() : 0;
    if (poolPid > 0) processes.push({ role: 'session-host-pool', pid: poolPid });
  } catch (error) {
    reportProbeFailure(errorSink, 'server-memory-sampler-session-host-pid', error);
  }
  try {
    const desktopPid = Number(desktopIndex?.status?.()?.pid) || 0;
    if (desktopPid > 0) processes.push({ role: 'desktop-index', pid: desktopPid });
  } catch (error) {
    reportProbeFailure(errorSink, 'server-memory-sampler-desktop-index-pid', error);
  }
  return processes;
}

function readRuntimeSources(sources, method) {
  return Object.fromEntries(Object.entries(sources || {}).map(([name, source]) => [
    name,
    (() => {
      const resolved = typeof source === 'function' ? source() : source;
      if (!method) return resolved;
      return resolved && typeof resolved[method] === 'function' ? resolved[method]() : null;
    })(),
  ]));
}

function startServerMemorySamplerRuntime(options = {}) {
  const {
    record,
    sessionHostManager,
    desktopIndex,
    footprintSampler,
    cacheSources,
    poolSources,
    errorSink,
    // () => [{ owner, memory }] over the read-pool / db-owner worker clients.
    // Forwarded verbatim; absent -> the sampler's own () => [] default keeps workers[] empty.
    workersSource,
    // () => the work in flight at sample time (read-pool ops, db-owner
    // pending ops, recent main-loop spans). Forwarded verbatim; absent -> the sampler's () => null
    // default keeps the row's `inFlight` null.
    inFlightSource,
    // { sampleFootprintRegions(pid) } for the main pid -- the categorized
    // `/usr/bin/footprint` read. Forwarded verbatim; absent -> main.regions stays null.
    regionSampler,
    samplerOptions,
  } = options;
  // Reuse the SAME 'mirrors-report' IPC round trip
  // perf-summary already drives (server.js requestPoolMirrorsReport()) -- no second mirrors
  // path. Absent sessionHostManager (no pool wired) -> no mirrorsSampler, poolHost.attributedMB
  // stays null exactly like footprintSampler's own optionality above.
  const mirrorsSampler = sessionHostManager && typeof sessionHostManager.requestPoolMirrorsReport === 'function'
    ? { sampleMirrors: () => sessionHostManager.requestPoolMirrorsReport() }
    : null;
  const sampler = createServerMemorySampler({
    ...samplerOptions,
    record,
    footprintSampler,
    mirrorsSampler,
    // Explicit workersSource wins; otherwise a workersSource carried in samplerOptions (test seam).
    workersSource: typeof workersSource === 'function' ? workersSource : samplerOptions?.workersSource,
    // Forwarded the same way, so server.js's one call site wires all three probes.
    inFlightSource: typeof inFlightSource === 'function' ? inFlightSource : samplerOptions?.inFlightSource,
    regionSampler: regionSampler || samplerOptions?.regionSampler || null,
    listProcesses: () => serverProcessList({ sessionHostManager, desktopIndex, errorSink }),
    buildLedgerInput: () => ({
      processMemory: process.memoryUsage(),
      caches: readRuntimeSources(cacheSources, 'status'),
      pools: readRuntimeSources(poolSources),
    }),
  });
  sampler.start();
  return sampler;
}

module.exports = {
  serverProcessList,
  startServerMemorySamplerRuntime,
};
