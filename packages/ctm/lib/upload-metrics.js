'use strict';

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
}

function numberOption(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function createUploadMetrics(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const windowMs = Math.max(1_000, Number(options.windowMs) || 5 * 60_000);
  // The verdict knobs (thresholds and window). Their defaults are exactly the literals this file
  // used before (2,000 ms threshold, 5-minute window), so passing no options keeps today's
  // behaviour; each knob can be overridden through options.
  const p95ThresholdMs = numberOption(options.p95ThresholdMs, 2_000);
  const minSamplesForP95 = Math.max(1, numberOption(options.minSamplesForP95, 5));
  const hostStallMinLatencyMs = numberOption(options.hostStallMinLatencyMs, 2_000);
  const hostStallOverlapFraction = Math.min(1, Math.max(0, numberOption(options.hostStallOverlapFraction, 0.5)));
  const getContext = typeof options.getContext === 'function' ? options.getContext : () => ({});
  const onDegradedChange = typeof options.onDegradedChange === 'function' ? options.onDegradedChange : () => {};
  const uploads = [];
  const urgentYields = [];
  let lastDegraded = false;
  // One degraded run = one episode. `episodeId` is 0 while healthy and holds the run's start
  // timestamp while degraded; `lastEpisodeId` remembers the finished run so a new one can never
  // reuse its id (useful when the injected clock does not advance between runs).
  let episodeId = 0;
  let lastEpisodeId = 0;

  function prune() {
    const cutoff = now() - windowMs;
    while (uploads.length && uploads[0].at < cutoff) uploads.shift();
    while (urgentYields.length && urgentYields[0].at < cutoff) urgentYields.shift();
  }

  function snapshot() {
    prune();
    const context = getContext() || {};
    const successes = uploads.filter(item => item.ok);
    const latencies = successes.map(item => item.latencyMs);
    // Attribute before you alert. A request's verdict is charged only for the time it was
    // actually ours -- main-loop-block time that overlapped its span is subtracted out. Raw
    // latency is still reported unchanged (p50Ms/p95Ms/p99Ms below).
    const attributed = successes.map(item => Math.max(0, item.latencyMs - item.stallOverlapMs));
    const yieldValues = urgentYields.map(item => item.latencyMs);
    const suppliedLag = Object.hasOwn(context, 'journalLagMs');
    const suppliedBacklog = Object.hasOwn(context, 'journalBacklog');
    const journalUnavailable = context.journalAppendAvailable === false
      || (suppliedLag && context.journalLagMs == null)
      || (suppliedBacklog && context.journalBacklog == null);
    const journalLagMs = journalUnavailable ? null : Number(context.journalLagMs || 0);
    // A journal lag past the threshold is either a KNOWN load-pressure deferral (journalDeferred)
    // or an unexplained wedge. These are mutually exclusive — exactly one of the two reasons fires,
    // never both.
    const journalDeferred = context.journalDeferred === true;
    const p95Ms = percentile(latencies, 0.95);
    const attributedP95Ms = percentile(attributed, 0.95);
    // A host stall is a different fact, not a slow upload. Only samples that BOTH look slow
    // and are mostly accounted for by main-loop block time qualify, so an ordinary slow write
    // (no deschedule evidence) can never masquerade as one.
    const hostStall = successes.filter(item => item.latencyMs > hostStallMinLatencyMs
      && item.stallOverlapMs >= hostStallOverlapFraction * item.latencyMs);
    let hostStallMaxMs = 0;
    let hostStallSignal = '';
    for (const item of hostStall) {
      if (item.latencyMs > hostStallMaxMs) {
        hostStallMaxMs = item.latencyMs;
        hostStallSignal = item.stallSignal;
      }
    }
    const degradedReasons = [];
    // A percentile is not a verdict until it has samples. The floor is what keeps one slow
    // success (where p95 == max by construction) from lighting the latency alarm.
    if (latencies.length >= minSamplesForP95 && attributedP95Ms > p95ThresholdMs) degradedReasons.push('upload-p95');
    if (hostStall.length > 0) degradedReasons.push('host-stall');
    if (journalUnavailable) degradedReasons.push('journal-unavailable');
    else if (journalLagMs > 30_000) {
      degradedReasons.push(journalDeferred ? 'journal-drain-deferred' : 'journal-lag');
    }
    const degraded = degradedReasons.length > 0;
    if (degraded && !lastDegraded) episodeId = Math.max(now(), lastEpisodeId + 1);
    else if (!degraded && lastDegraded) {
      lastEpisodeId = episodeId;
      episodeId = 0;
    }
    const status = {
      windowMs,
      sampleCount: uploads.length,
      successCount: latencies.length,
      failureCount: uploads.filter(item => !item.ok).length,
      p50Ms: percentile(latencies, 0.50),
      p95Ms,
      p99Ms: percentile(latencies, 0.99),
      attributedP95Ms,
      hostStallSamples: hostStall.length,
      hostStallMaxMs,
      hostStallSignal,
      urgentYieldSamples: yieldValues.length,
      urgentYieldP50Ms: percentile(yieldValues, 0.50),
      urgentYieldP95Ms: percentile(yieldValues, 0.95),
      degraded,
      degradedReasons,
      // Set BEFORE onDegradedChange fires, so a transition handler can record the id it is
      // transitioning into.
      episodeId,
      ...context,
    };
    if (status.degraded !== lastDegraded) {
      lastDegraded = status.degraded;
      onDegradedChange(status.degraded, status);
    }
    return status;
  }

  function recordUpload(event = {}) {
    uploads.push({
      at: now(),
      latencyMs: Math.max(0, Number(event.latencyMs || 0)),
      ok: event.ok !== false,
      source: String(event.source || ''),
      // Store-only. How much main-loop-block time overlapped this request's span, and which
      // signal perf-tracker attributed it to ('' when nothing overlapped). The snapshot consumes
      // these to compute attributedMs and the host-stall reason; no verdict changes here.
      stallOverlapMs: Math.max(0, Number(event.stallOverlapMs || 0)),
      stallSignal: String(event.stallSignal || ''),
    });
    return snapshot();
  }

  function recordUrgentYield(latencyMs) {
    urgentYields.push({ at: now(), latencyMs: Math.max(0, Number(latencyMs || 0)) });
    return snapshot();
  }

  return { recordUpload, recordUrgentYield, getStatus: snapshot };
}

module.exports = { createUploadMetrics, percentile };
