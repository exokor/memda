'use strict';

const crypto = require('node:crypto');

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function scalar(value) {
  return Math.max(0, finite(value, 0));
}

function sanitizeEvidence(input = {}) {
  input = input && typeof input === 'object' ? input : {};
  return Object.freeze({
    signal: String(input.signal || '').slice(0, 80),
    cpuMs: scalar(input.cpuMs),
    cpuPct: scalar(input.cpuPct),
    mainThreadCpuMs: scalar(input.mainThreadCpuMs ?? input.cpuMs),
    mainThreadCpuPct: scalar(input.mainThreadCpuPct ?? input.cpuPct),
    processCpuMs: scalar(input.processCpuMs),
    processCpuPct: scalar(input.processCpuPct),
    rssDeltaBytes: finite(input.rssDeltaBytes, 0),
    gcCountDelta: scalar(input.gcCountDelta),
    gcMsDelta: scalar(input.gcMsDelta),
    minorPageFaultDelta: scalar(input.minorPageFaultDelta),
    majorPageFaultDelta: scalar(input.majorPageFaultDelta),
    fsReadDelta: scalar(input.fsReadDelta),
    fsWriteDelta: scalar(input.fsWriteDelta),
    // The deciding numbers of the sleep-vs-freeze verdict used to be dropped
    // here, so the next sleep or freeze could not be diagnosed from /api/diagnostics/event-loop.
    // suspendedMs is the watchdog worker's measured suspension overlap with this incident.
    syncIoMsDelta: scalar(input.syncIoMsDelta),
    mainDbMsDelta: scalar(input.mainDbMsDelta),
    offCpuMs: scalar(input.offCpuMs),
    offCpuUnexplainedMs: scalar(input.offCpuUnexplainedMs),
    suspendedMs: scalar(input.suspendedMs),
    voluntaryContextSwitchDelta: scalar(input.voluntaryContextSwitchDelta),
    involuntaryContextSwitchDelta: scalar(input.involuntaryContextSwitchDelta),
    hostFreeBytes: scalar(input.hostFreeBytes),
    hostTotalBytes: scalar(input.hostTotalBytes),
    freePagesPct: input.freePagesPct == null ? null : scalar(input.freePagesPct),
    loadPerCore: input.loadPerCore == null ? null : scalar(input.loadPerCore),
  });
}

function sanitizeMemory(input = {}, evidence = {}) {
  input = input && typeof input === 'object' ? input : {};
  evidence = evidence && typeof evidence === 'object' ? evidence : {};
  return Object.freeze({
    rss: scalar(input.rss ?? evidence.rssBytes),
    heapUsed: scalar(input.heapUsed ?? evidence.heapUsedBytes),
    heapTotal: scalar(input.heapTotal ?? evidence.heapTotalBytes),
    external: scalar(input.external ?? evidence.externalBytes),
    arrayBuffers: scalar(input.arrayBuffers ?? evidence.arrayBuffersBytes),
  });
}

function sanitizeLane(input = {}) {
  input = input && typeof input === 'object' ? input : {};
  const output = {};
  for (const key of [
    'ready', 'closed', 'degraded', 'active', 'queued', 'pending', 'pendingClientRequests',
    'workerActive', 'workerActiveMs', 'inFlight', 'heavyInFlight', 'heavyWaiting',
    'activeGitProbes', 'pendingGitProbes', 'peakGitProbes', 'startedGitProbes',
    'completedGitProbes', 'concurrency', 'size',
  ]) {
    if (typeof input[key] === 'boolean' || typeof input[key] === 'string') output[key] = input[key];
    else if (Number.isFinite(Number(input[key]))) output[key] = Number(input[key]);
  }
  return Object.freeze(output);
}

function sanitizeProcessLanes(input = {}) {
  input = input && typeof input === 'object' ? input : {};
  return Object.freeze({
    readPool: sanitizeLane(input.readPool),
    worktreeWorker: sanitizeLane(input.worktreeWorker),
    dbOwner: sanitizeLane(input.dbOwner),
  });
}

function createEventLoopIncidentStore(options = {}) {
  const limit = Math.max(1, Math.floor(finite(options.limit, 100)));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const incidents = [];

  function record(input = {}) {
    const endedAt = finite(input.endedAt, now());
    const blockedMs = Math.max(0, finite(input.blockedMs, 0));
    const startedAt = finite(input.startedAt, endedAt - blockedMs);
    const evidence = sanitizeEvidence(input.evidence);
    const incident = Object.freeze({
      id: `el-${endedAt.toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      serverBootId: String(input.serverBootId || '').slice(0, 80),
      startedAt,
      endedAt: Math.max(startedAt, endedAt),
      blockedMs,
      op: String(input.op || '(unknown)').slice(0, 120),
      cpuDeltaMs: Math.max(0, finite(input.cpuDeltaMs, 0)),
      cpuFraction: Math.max(0, finite(input.cpuFraction, 0)),
      mainThreadCpuDeltaMs: Math.max(0, finite(input.mainThreadCpuDeltaMs ?? input.cpuDeltaMs, 0)),
      mainThreadCpuFraction: Math.max(0, finite(input.mainThreadCpuFraction ?? input.cpuFraction, 0)),
      processCpuDeltaMs: Math.max(0, finite(input.processCpuDeltaMs, 0)),
      processCpuFraction: Math.max(0, finite(input.processCpuFraction, 0)),
      idleDuringGap: input.idleDuringGap === true,
      loadPerCore: input.loadPerCore == null ? null : Math.max(0, finite(input.loadPerCore, 0)),
      attribution: String(input.attribution || '').slice(0, 80),
      memory: sanitizeMemory(input.memory, input.evidence),
      evidence,
      processLanes: sanitizeProcessLanes(input.processLanes),
    });
    incidents.push(incident);
    if (incidents.length > limit) incidents.splice(0, incidents.length - limit);
    return incident;
  }

  function correlate(window = {}) {
    const offsetMs = finite(window.clockOffsetMs, 0);
    const uncertaintyMs = Math.max(0, finite(window.clockUncertaintyMs, 0));
    const startedAt = finite(window.startedAt, 0) + offsetMs - uncertaintyMs;
    const endedAt = Math.max(startedAt, finite(window.endedAt, startedAt) + offsetMs + uncertaintyMs);
    for (let index = incidents.length - 1; index >= 0; index -= 1) {
      const incident = incidents[index];
      if (incident.endedAt >= startedAt && incident.startedAt <= endedAt) return incident;
    }
    return null;
  }

  // The typing rollup used to carry only eventLoopMaxMs
  // (correlate's single nearest-overlap incident). summarize() sums every incident
  // overlapping the minute window (same overlap test as correlate) into blockedMs, splits it
  // busy (mainThreadCpuFraction >= 0.5) vs desched, and names the largest single block as
  // topOp — the row that decides (which concurrent main-thread task owned the freeze)
  // without another live debugging session.
  function summarize(window = {}) {
    const startedAt = finite(window.startedAt, 0);
    const endedAt = Math.max(startedAt, finite(window.endedAt, startedAt));
    let blockedMs = 0;
    let busyMs = 0;
    let deschedMs = 0;
    let count = 0;
    let topOp = null;
    for (const incident of incidents) {
      if (incident.endedAt < startedAt || incident.startedAt > endedAt) continue;
      const overlapMs = Math.max(0, Math.min(incident.endedAt, endedAt) - Math.max(incident.startedAt, startedAt));
      if (overlapMs <= 0) continue;
      count += 1;
      blockedMs += overlapMs;
      if (incident.mainThreadCpuFraction >= 0.5) busyMs += overlapMs;
      else deschedMs += overlapMs;
      if (!topOp || incident.blockedMs > topOp.maxMs) {
        topOp = { name: incident.op, maxMs: incident.blockedMs, cpuFraction: incident.mainThreadCpuFraction };
      }
    }
    return { blockedMs, busyMs, deschedMs, count, topOp };
  }

  return {
    record,
    correlate,
    summarize,
    list: () => incidents.slice(),
    clear: () => { incidents.length = 0; },
  };
}

module.exports = { createEventLoopIncidentStore, sanitizeProcessLanes };
