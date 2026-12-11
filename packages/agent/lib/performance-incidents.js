'use strict';

const DEFAULT_LIMIT = 256;
const SEVERE_DELAY_MS = 500;

function _finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function _workerOverlap(context) {
  const pool = context?.worker_pool || {};
  const busy = _finite(pool.busy ?? pool.busyCount);
  const queued = _finite(pool.queued ?? pool.queueDepth ?? pool.queuedOrRunning);
  return {
    worker_active: busy > 0,
    worker_queued: queued > Math.max(0, busy),
    worker_busy: Math.max(0, busy),
    worker_queue_depth: Math.max(0, queued),
    scheduler_active: Array.isArray(context?.scheduler?.active)
      ? context.scheduler.active.length
      : 0,
  };
}

function classifyIncident(sample = {}) {
  const foreground = sample.foreground && typeof sample.foreground === 'object'
    ? sample.foreground
    : null;
  const gc = sample.gc && typeof sample.gc === 'object' ? sample.gc : null;
  const cpu = sample.cpu && typeof sample.cpu === 'object' ? sample.cpu : {};
  const elu = sample.elu && typeof sample.elu === 'object' ? sample.elu : {};
  const overlap = _workerOverlap(sample.context);
  const evidence = [];
  let classification = 'unknown';

  if (foreground?.kind === 'sync_db') {
    classification = 'main_sync_db';
    evidence.push(`foreground:${String(foreground.name || 'db').slice(0, 120)}`);
  } else if (foreground?.kind === 'sync_io') {
    classification = 'main_sync_io';
    evidence.push(`foreground:${String(foreground.name || 'io').slice(0, 120)}`);
  } else if (foreground?.kind === 'ipc_decode') {
    classification = 'ipc_decode';
    evidence.push(`foreground:${String(foreground.name || 'ipc').slice(0, 120)}`);
  } else if (_finite(gc?.durationMs) >= Math.max(20, _finite(sample.delayMs) * 0.5)) {
    classification = 'main_gc';
    evidence.push(`gc:${String(gc.kind || 'unknown').slice(0, 40)}:${Math.round(_finite(gc.durationMs))}ms`);
  } else if (
    overlap.worker_active
    && _finite(cpu.processRatio) >= 0.8
    && _finite(cpu.workerRatio, -1) >= 0.5
    && _finite(cpu.mainRatio, 0) < 0.5
  ) {
    classification = 'worker_pressure';
    evidence.push(`worker_cpu:${_finite(cpu.workerRatio).toFixed(2)}`);
  } else if (
    _finite(sample.delayMs) >= 100
    && _finite(cpu.processRatio, 1) < 0.1
    && _finite(elu.utilization, 1) < 0.1
  ) {
    classification = 'host_descheduled';
    evidence.push(`process_cpu:${_finite(cpu.processRatio).toFixed(2)}`);
    evidence.push(`elu:${_finite(elu.utilization).toFixed(2)}`);
  } else if (
    !overlap.worker_active
    && (_finite(cpu.processRatio) >= 0.5 || _finite(cpu.processMs) >= _finite(sample.delayMs) * 0.5)
  ) {
    classification = 'main_cpu';
    evidence.push(`main_cpu:${_finite(cpu.processRatio).toFixed(2)}`);
  } else if (_finite(cpu.mainRatio) >= 0.5) {
    classification = 'main_cpu';
    evidence.push(`main_cpu:${_finite(cpu.mainRatio).toFixed(2)}`);
  }

  return { classification, evidence, overlap };
}

class PerformanceIncidentStore {
  constructor(options = {}) {
    this.limit = Math.max(1, Math.min(4096, Number(options.limit) || DEFAULT_LIMIT));
    this.generation = String(options.generation || `${process.pid}-${Date.now()}`);
    this._events = [];
    this._nextId = 1;
    this._recorded = 0;
  }

  record(event = {}) {
    const atMs = Number.isFinite(Number(event.atMs)) ? Number(event.atMs) : Date.now();
    const normalized = {
      id: `${this.generation}:${this._nextId++}`,
      generation: this.generation,
      at: new Date(atMs).toISOString(),
      at_ms: atMs,
      delay_ms: Math.max(0, Math.round(_finite(event.delayMs ?? event.delay_ms))),
      classification: String(event.classification || 'unknown'),
      evidence: Array.isArray(event.evidence) ? event.evidence.slice(0, 12) : [],
      overlap: event.overlap && typeof event.overlap === 'object' ? event.overlap : {},
      metrics: event.metrics && typeof event.metrics === 'object' ? event.metrics : {},
      context: event.context && typeof event.context === 'object' ? event.context : null,
    };
    this._events.push(normalized);
    this._recorded += 1;
    if (this._events.length > this.limit) this._events.splice(0, this._events.length - this.limit);
    return normalized;
  }

  reset(options = {}) {
    this._events.length = 0;
    this._nextId = 1;
    this._recorded = 0;
    if (options.generation) this.generation = String(options.generation);
  }

  snapshot(options = {}) {
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const severeLookbackMs = Math.max(0, Number(options.severeLookbackMs) || 15 * 60 * 1000);
    const compact = options.compact === true;
    let source = this._events;
    if (compact) {
      const recent = this._events.slice(-7);
      const retainedSevere = [...this._events].reverse().find((event) => (
        event.delay_ms >= SEVERE_DELAY_MS && nowMs - event.at_ms <= severeLookbackMs
      ));
      source = retainedSevere && !recent.includes(retainedSevere)
        ? [retainedSevere, ...recent]
        : this._events.slice(-8);
      source.sort((a, b) => a.at_ms - b.at_ms);
    }
    const incidents = source.map((event) => compact ? {
      id: event.id,
      generation: event.generation,
      at: event.at,
      at_ms: event.at_ms,
      delay_ms: event.delay_ms,
      classification: event.classification,
      evidence: event.evidence,
    } : { ...event });
    const unknown = this._events.filter((event) => event.classification === 'unknown').length;
    const severeRecent = this._events.filter((event) => (
      event.delay_ms >= SEVERE_DELAY_MS && nowMs - event.at_ms <= severeLookbackMs
    )).length;
    return {
      generation: this.generation,
      limit: this.limit,
      total: this._events.length,
      recorded: this._recorded,
      unknown: unknown,
      unknown_share_pct: this._events.length ? Math.round((unknown / this._events.length) * 1000) / 10 : 0,
      severe_recent: severeRecent,
      incidents,
    };
  }
}

module.exports = {
  DEFAULT_LIMIT,
  SEVERE_DELAY_MS,
  PerformanceIncidentStore,
  classifyIncident,
};
