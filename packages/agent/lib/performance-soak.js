'use strict';

const fsp = require('node:fs/promises');
const { performance } = require('node:perf_hooks');

const MIB = 1024 * 1024;

function percentile(values, quantile) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1));
  return sorted[index];
}

function parseDuration(value, fallbackMs) {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i.exec(String(value || '').trim());
  if (!match) return fallbackMs;
  const multiplier = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(match[2] || 'ms').toLowerCase()];
  return Math.max(1, Math.round(Number(match[1]) * multiplier));
}

function assertTargetUrl(baseUrl, options = {}) {
  const parsed = new URL(baseUrl);
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if ([3456, 3457].includes(port) && options.allowPrimaryReadOnly !== true) {
    const error = new Error(`Refusing primary performance target on port ${port}; use an isolated dev port`);
    error.code = 'MEMDA_PERF_PRIMARY_REFUSED';
    throw error;
  }
  return parsed.origin;
}

function endpointSummary(samples) {
  const latency = samples.filter((sample) => sample.ok).map((sample) => sample.latency_ms);
  return {
    requests: samples.length,
    succeeded: latency.length,
    errors: samples.length - latency.length,
    p50_ms: Math.round(percentile(latency, 0.50) * 10) / 10,
    p95_ms: Math.round(percentile(latency, 0.95) * 10) / 10,
    p99_ms: Math.round(percentile(latency, 0.99) * 10) / 10,
    max_ms: Math.round(Math.max(0, ...latency) * 10) / 10,
  };
}

function linearSlopePerHour(samples) {
  if (samples.length < 2) return 0;
  const origin = samples[0].at_ms;
  const points = samples.map((sample) => ({ x: (sample.at_ms - origin) / 3_600_000, y: sample.value }));
  const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length;
  const meanY = points.reduce((sum, point) => sum + point.y, 0) / points.length;
  const denominator = points.reduce((sum, point) => sum + ((point.x - meanX) ** 2), 0);
  if (!denominator || !meanY) return 0;
  const slope = points.reduce((sum, point) => sum + ((point.x - meanX) * (point.y - meanY)), 0) / denominator;
  return (slope / meanY) * 100;
}

function queueDepth(health) {
  const writer = health?.brain_writer || {};
  const query = health?.brain_query || {};
  const runtime = health?.runtime || {};
  let total = Number(writer.pendingClientRequests) || 0;
  total += Number(query.queuedOrRunning ?? query.pendingClientRequests) || 0;
  total += Number(runtime.queuedOrRunning ?? runtime.pendingClientRequests) || 0;
  for (const worker of query.workers || []) total += Number(worker.pending ?? worker.pendingClientRequests) || 0;
  for (const worker of runtime.workers || []) total += Number(worker.pending ?? worker.pendingClientRequests) || 0;
  return total;
}

function observeHealth(body, observation) {
  const health = body?.data || body || {};
  const eventLoop = health.event_loop || {};
  const latest = Array.isArray(eventLoop.samples)
    ? eventLoop.samples[eventLoop.samples.length - 1]
    : eventLoop.latest_sample;
  const atMs = Date.now();
  observation.eventLoopP99.push(Number(latest?.p99_ms ?? eventLoop.p99_ms) || 0);
  const rss = Number(latest?.memory?.rss_bytes);
  if (Number.isFinite(rss) && rss > 0) observation.rss.push({ at_ms: atMs, value: rss });
  observation.queues.push({ at_ms: atMs, value: queueDepth(health) });
  const violations = health.foreground_contract?.violations;
  if (Array.isArray(violations)) {
    observation.foregroundViolations = Math.max(observation.foregroundViolations, violations.filter((violation) => (
      Date.parse(violation?.ended_at || violation?.started_at || '') >= observation.startedAt
    )).length);
  }
  const recordedViolations = Number(
    health.foreground_contract?.violation_recorded ?? health.foreground_contract?.violation_count,
  );
  if (Number.isFinite(recordedViolations)) {
    if (observation.foregroundBaseline == null) observation.foregroundBaseline = recordedViolations;
    observation.foregroundViolations = Math.max(
      observation.foregroundViolations,
      Math.max(0, recordedViolations - observation.foregroundBaseline),
    );
  }
  for (const incident of eventLoop.incidents?.incidents || []) {
    if (incident?.id != null && Number(incident.at_ms ?? Date.parse(incident.at || '')) >= observation.startedAt) {
      observation.incidents.set(String(incident.id), incident);
    }
  }
}

function buildGates(report) {
  const incidents = report.incidents;
  const unknown = incidents.filter((incident) => incident.classification === 'unknown').length;
  const unknownShare = incidents.length ? (unknown / incidents.length) * 100 : 0;
  const queueFirst = report.series.queue_depth[0]?.value || 0;
  const queueLast = report.series.queue_depth.at(-1)?.value || 0;
  const gates = [
    ['health_p95_le_25ms', report.endpoints.health.p95_ms <= 25, report.endpoints.health.p95_ms, 25],
    ['status_p95_le_75ms', report.endpoints.status.p95_ms <= 75, report.endpoints.status.p95_ms, 75],
    ['interactive_p95_le_200ms', Math.max(report.endpoints.memories.p95_ms, report.endpoints.chat_search.p95_ms) <= 200,
      Math.max(report.endpoints.memories.p95_ms, report.endpoints.chat_search.p95_ms), 200],
    ['event_loop_p99_le_50ms', report.event_loop.p99_ms <= 50, report.event_loop.p99_ms, 50],
    ['zero_incidents_over_200ms', incidents.every((incident) => Number(incident.delay_ms) <= 200),
      incidents.filter((incident) => Number(incident.delay_ms) > 200).length, 0],
    ['unknown_attribution_below_10pct', unknownShare < 10, Math.round(unknownShare * 10) / 10, 10],
    ['zero_foreground_contract_violations', report.foreground_contract_violations === 0,
      report.foreground_contract_violations, 0],
    ['zero_endpoint_errors', Object.values(report.endpoints).every((endpoint) => endpoint.errors === 0),
      Object.values(report.endpoints).reduce((sum, endpoint) => sum + endpoint.errors, 0), 0],
    ['queue_not_growing', queueLast <= queueFirst + 1, queueLast - queueFirst, 1],
  ];
  if (report.wal.max_bytes != null) gates.push([
    'wal_below_64mib', report.wal.max_bytes < 64 * MIB, report.wal.max_bytes, 64 * MIB,
  ]);
  if (report.memory.rss_samples > 0) {
    gates.push(['rss_p95_le_800mib', report.memory.rss_p95_bytes <= 800 * MIB, report.memory.rss_p95_bytes, 800 * MIB]);
    gates.push(['rss_hard_max_below_1gib', report.memory.rss_max_bytes < 1024 * MIB, report.memory.rss_max_bytes, 1024 * MIB]);
    if (report.duration_ms >= 60 * 60 * 1000) {
      gates.push(['rss_slope_below_5pct_per_hour', report.memory.rss_slope_pct_per_hour < 5,
        report.memory.rss_slope_pct_per_hour, 5]);
    }
  }
  return gates.map(([name, passed, actual, target]) => ({ name, passed, actual, target }));
}

async function runPerformanceSoak(options = {}) {
  const baseUrl = assertTargetUrl(options.baseUrl, { allowPrimaryReadOnly: options.allowPrimaryReadOnly });
  const durationMs = Math.max(100, Number(options.durationMs) || 60 * 60 * 1000);
  const requestTimeoutMs = Math.max(100, Number(options.requestTimeoutMs) || 2000);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('Performance soak requires fetch');
  const endpointConfig = options.endpoints || {
    health: { path: '/api/memda/health', intervalMs: 50 },
    status: { path: '/api/memda/status', intervalMs: 500 },
    memories: { path: '/api/memda/memories?limit=25', intervalMs: 1000 },
    chat_search: { path: '/api/memda/chat/search?q=performance&limit=10', intervalMs: 2000 },
  };
  const raw = Object.fromEntries(Object.keys(endpointConfig).map((name) => [name, []]));
  const startedAt = Date.now();
  const observation = {
    startedAt, eventLoopP99: [], rss: [], queues: [], incidents: new Map(),
    foregroundBaseline: null, foregroundViolations: 0, wal: [],
  };
  const deadline = startedAt + durationMs;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const loops = Object.entries(endpointConfig).map(async ([name, config]) => {
    let nextAt = startedAt;
    while (Date.now() < deadline) {
      const waitMs = nextAt - Date.now();
      if (waitMs > 0) await sleep(waitMs);
      if (Date.now() >= deadline) break;
      const began = performance.now();
      let body = null;
      let ok = false;
      let status = 0;
      let error = null;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
      try {
        const response = await fetchImpl(`${baseUrl}${config.path}`, { signal: controller.signal });
        status = response.status;
        const text = await response.text();
        if (Buffer.byteLength(text, 'utf8') > 4 * MIB) throw new Error('Performance response exceeds 4 MiB');
        body = text ? JSON.parse(text) : null;
        ok = response.ok;
        if (!ok) error = `HTTP ${status}`;
      } catch (caught) {
        error = caught?.name === 'AbortError' ? 'timeout' : String(caught?.message || caught);
      } finally {
        clearTimeout(timer);
      }
      raw[name].push({ at_ms: Date.now(), latency_ms: performance.now() - began, ok, status, error });
      if (name === 'health' && body) observeHealth(body, observation);
      nextAt += Math.max(10, Number(config.intervalMs) || 1000);
      if (nextAt < Date.now() - Number(config.intervalMs || 1000)) nextAt = Date.now();
    }
  });
  const walLoop = options.walPath ? (async () => {
    while (Date.now() < deadline) {
      try { observation.wal.push({ at_ms: Date.now(), value: (await fsp.stat(options.walPath)).size }); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; observation.wal.push({ at_ms: Date.now(), value: 0 }); }
      await sleep(Math.min(1000, Math.max(50, deadline - Date.now())));
    }
  })() : Promise.resolve();
  await Promise.all([...loops, walLoop]);

  const rssValues = observation.rss.map((sample) => sample.value);
  const report = {
    schema_version: 1,
    target: baseUrl,
    started_at: new Date(startedAt).toISOString(),
    ended_at: new Date().toISOString(),
    duration_ms: Date.now() - startedAt,
    endpoints: Object.fromEntries(Object.entries(raw).map(([name, samples]) => [name, endpointSummary(samples)])),
    event_loop: {
      p99_ms: Math.round(percentile(observation.eventLoopP99, 0.99) * 10) / 10,
      max_p99_ms: Math.max(0, ...observation.eventLoopP99),
      samples: observation.eventLoopP99.length,
    },
    incidents: Array.from(observation.incidents.values()).sort((a, b) => Number(a.at_ms) - Number(b.at_ms)),
    foreground_contract_violations: observation.foregroundViolations,
    memory: {
      rss_samples: rssValues.length,
      rss_p95_bytes: percentile(rssValues, 0.95),
      rss_max_bytes: Math.max(0, ...rssValues),
      rss_slope_pct_per_hour: Math.round(linearSlopePerHour(observation.rss) * 100) / 100,
    },
    wal: {
      samples: observation.wal.length,
      max_bytes: observation.wal.length ? Math.max(...observation.wal.map((sample) => sample.value)) : null,
    },
    series: { rss: observation.rss, queue_depth: observation.queues, wal_bytes: observation.wal },
  };
  report.gates = buildGates(report);
  report.passed = report.gates.every((gate) => gate.passed);
  return report;
}

module.exports = {
  assertTargetUrl,
  buildGates,
  parseDuration,
  percentile,
  runPerformanceSoak,
};
