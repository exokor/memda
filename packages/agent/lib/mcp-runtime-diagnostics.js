'use strict';

const PHASES = new Set([
  'process_spawn',
  'stdin_ready',
  'initialize_received',
  'local_response_built',
  'proxy_connect',
  'first_byte',
  'completion',
  'timeout',
  'supervisor_recovery',
]);
const OUTCOMES = new Set(['started', 'success', 'error', 'timeout', 'degraded']);
const PROTOCOLS = new Set(['2025-06-18', '2025-03-26']);
const BREAKER_STATES = new Set(['closed', 'open', 'half_open', 'disabled']);

function methodClass(method) {
  const value = String(method || 'other');
  if (value === 'initialize') return 'initialize';
  if (value === 'ping') return 'ping';
  if (value.endsWith('/list')) return 'list';
  if (value === 'tools/call') return 'tool_call';
  if (value === 'resources/read') return 'resource_read';
  if (value === 'prompts/get') return 'prompt_get';
  if (value.startsWith('notifications/')) return 'notification';
  return 'other';
}

function boundedDuration(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(15 * 60 * 1000, Math.round(number * 1000) / 1000);
}

function addDurationTotal(total, duration) {
  return Math.min(Number.MAX_SAFE_INTEGER, total + duration);
}

function elapsedDuration(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.round(number * 1000) / 1000);
}

class McpRuntimeDiagnostics {
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.startedAt = this.now();
    this.phases = Object.create(null);
    this.last = null;
    this.recordPhase('process_spawn', { durationMs: 0, outcome: 'started' });
  }

  elapsedMs() {
    return elapsedDuration(this.now() - this.startedAt);
  }

  recordPhase(phase, dimensions = {}) {
    const name = PHASES.has(phase) ? phase : 'other';
    const outcome = OUTCOMES.has(dimensions.outcome) ? dimensions.outcome : 'other';
    const durationMs = boundedDuration(dimensions.durationMs);
    const summary = this.phases[name] || {
      count: 0,
      total_ms: 0,
      max_ms: 0,
      last_ms: 0,
      by_outcome: Object.create(null),
    };
    summary.count += 1;
    summary.total_ms = addDurationTotal(summary.total_ms, durationMs);
    summary.max_ms = Math.max(summary.max_ms, durationMs);
    summary.last_ms = durationMs;
    summary.by_outcome[outcome] = (summary.by_outcome[outcome] || 0) + 1;
    this.phases[name] = summary;
    this.last = {
      phase: name,
      method_class: methodClass(dimensions.method),
      outcome,
      protocol: PROTOCOLS.has(dimensions.protocol) ? dimensions.protocol : 'other',
      breaker_state: BREAKER_STATES.has(dimensions.breakerState) ? dimensions.breakerState : 'unknown',
    };
    return this.last;
  }

  snapshot() {
    const phases = {};
    for (const [name, value] of Object.entries(this.phases)) {
      phases[name] = { ...value, by_outcome: { ...value.by_outcome } };
    }
    return {
      uptime_ms: this.elapsedMs(),
      phases,
      last: this.last ? { ...this.last } : null,
    };
  }
}

let shared = null;
function getMcpRuntimeDiagnostics() {
  if (!shared) shared = new McpRuntimeDiagnostics();
  return shared;
}

function resetMcpRuntimeDiagnosticsForTests() {
  shared = null;
}

module.exports = {
  McpRuntimeDiagnostics,
  getMcpRuntimeDiagnostics,
  methodClass,
  resetMcpRuntimeDiagnosticsForTests,
};
