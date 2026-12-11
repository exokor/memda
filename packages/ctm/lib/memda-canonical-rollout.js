'use strict';

const { transcriptMutationOwner } = require('./memda-transcript-mutation');
const { registerFlag } = require('./env-flags');

registerFlag('CTM_MEMDA_CANONICAL_MATERIALIZATION', { kind: 'bool', default: true, desc: 'Materialize canonical memda transcripts. Opt-out.', expires: null });
registerFlag('CTM_MEMDA_CANONICAL_PREWARM', { kind: 'bool', default: false, desc: 'Idle-prewarm canonical materialization. Opt-in.', expires: null });

const COVERAGE_LABELS = new Set(['complete', 'partial', 'missing', 'unaddressable', 'conflict']);
const DELETE_PATH_LABELS = new Set([
  'direct_canonical', 'alias_lookup', 'newly_materialized', 'failed',
]);

// Preserved for the injected-env branch below. Old token set also treats
// 'disabled' as falsy, which the canonical registry parser does not — that
// one extra token is why this stays a distinct fallback rather than a thin
// wrapper.
function flagEnabled(value, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  return !['0', 'false', 'no', 'off', 'disabled'].includes(String(value).trim().toLowerCase());
}

function canonicalMaterializationEnabled(env = process.env) {
  if (env === process.env) return require('./env-flags').boolFlag('CTM_MEMDA_CANONICAL_MATERIALIZATION', true);
  return flagEnabled(env.CTM_MEMDA_CANONICAL_MATERIALIZATION, true);
}

function canonicalPrewarmEnabled(env = process.env) {
  const materialization = env === process.env
    ? require('./env-flags').boolFlag('CTM_MEMDA_CANONICAL_MATERIALIZATION', true)
    : canonicalMaterializationEnabled(env);
  const prewarm = env === process.env
    ? require('./env-flags').boolFlag('CTM_MEMDA_CANONICAL_PREWARM', false)
    : flagEnabled(env.CTM_MEMDA_CANONICAL_PREWARM, false);
  return materialization && prewarm;
}

function coverageStatusForEnvelope(envelope, coverage) {
  if (envelope?.error) {
    return ['canonical_source_identity_missing', 'canonical_source_identity_unaddressable']
      .includes(String(envelope.error.code)) ? 'unaddressable' : 'conflict';
  }
  if (!coverage) return 'missing';
  if (coverage.status === 'conflict') return 'conflict';
  const source = envelope?.source || {};
  return coverage.status === 'complete'
    && String(coverage.source_identity_digest || '') === String(source.identity_digest || '')
    && Number(coverage.source_row_count) === Number(source.row_count)
    && Number(coverage.source_prompt_count) === Number(source.prompt_count)
    && Number(coverage.source_projection_epoch) === Number(source.projection_epoch)
    ? 'complete' : 'partial';
}

function boundedLabel(value, allowed) {
  const label = String(value || '').trim();
  return allowed.has(label) ? label : 'unknown';
}

class CanonicalMaterializationMetrics {
  constructor() {
    this.coverage = Object.create(null);
    this.duration = { count: 0, sum: 0, max: 0, rows_sum: 0 };
    this.conflicts = Object.create(null);
    this.deleteResolution = Object.create(null);
    this.sourceProjectionChanged = 0;
    this.durationSamples = [];
  }

  recordCoverage(status) {
    const label = boundedLabel(status, COVERAGE_LABELS);
    this.coverage[label] = (this.coverage[label] || 0) + 1;
  }

  recordMaterialization({ durationMs = 0, rows = 0 } = {}) {
    const duration = Math.max(0, Number(durationMs) || 0);
    this.duration.count += 1;
    this.duration.sum += duration;
    this.duration.max = Math.max(this.duration.max, duration);
    this.duration.rows_sum += Math.max(0, Number(rows) || 0);
    this.durationSamples.push(duration);
    if (this.durationSamples.length > 256) this.durationSamples.shift();
  }

  recordConflict(code) {
    const raw = String(code || 'unknown');
    const label = /^canonical_[a-z0-9_]+$/.test(raw) ? raw : 'unknown';
    this.conflicts[label] = (this.conflicts[label] || 0) + 1;
  }

  recordDeleteResolution(path) {
    const label = boundedLabel(path, DELETE_PATH_LABELS);
    this.deleteResolution[label] = (this.deleteResolution[label] || 0) + 1;
  }

  recordSourceProjectionChanged() {
    this.sourceProjectionChanged += 1;
  }

  snapshot() {
    const sortedDurations = [...this.durationSamples].sort((left, right) => left - right);
    const percentile = (fraction) => sortedDurations.length
      ? sortedDurations[Math.min(sortedDurations.length - 1, Math.ceil(sortedDurations.length * fraction) - 1)]
      : 0;
    return {
      memda_canonical_coverage_total: { ...this.coverage },
      memda_materialization_duration_ms: {
        ...this.duration,
        p50: percentile(0.5),
        p95: percentile(0.95),
        sample_count: sortedDurations.length,
      },
      memda_materialization_conflicts_total: { ...this.conflicts },
      memda_delete_resolution_total: { ...this.deleteResolution },
      memda_source_projection_changed_total: this.sourceProjectionChanged,
    };
  }
}

function sourceIdentity(source) {
  return String(source?.chatSessionId || source?.agentSessionId || source?.id || source?.jsonlPath || '');
}

function createIdleConversationPrewarmer({
  listSources,
  materialize,
  batchSize = 2,
  intervalMs = 30_000,
  isEnabled = () => true,
  onError = () => {},
} = {}) {
  if (typeof listSources !== 'function' || typeof materialize !== 'function') {
    throw new Error('Idle conversation prewarmer requires listSources and materialize');
  }
  const completed = new Set();
  let running = null;
  let timer = null;

  const tick = async () => {
    if (!isEnabled()) return { skipped: true, reason: 'disabled' };
    if (running) return { skipped: true, reason: 'tick-in-progress' };
    running = (async () => {
      const candidates = Array.from(listSources() || []).filter((source) => source?.type === 'memda'
        && source.jsonlPath && !source.abortController && !transcriptMutationOwner(source)
        && !completed.has(sourceIdentity(source)));
      let processed = 0;
      let failed = 0;
      for (const source of candidates.slice(0, Math.max(1, Number(batchSize) || 1))) {
        try {
          await materialize(source);
          completed.add(sourceIdentity(source));
          processed += 1;
        } catch (error) {
          failed += 1;
          try { onError(error, source); } catch {}
        }
      }
      return { processed, failed, remaining: Math.max(0, candidates.length - processed - failed) };
    })();
    try { return await running; } finally { running = null; }
  };

  const start = () => {
    if (timer) return timer;
    timer = setInterval(() => { void tick(); }, Math.max(1000, Number(intervalMs) || 30_000));
    timer.unref?.();
    return timer;
  };
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  return { tick, start, stop };
}

const canonicalMaterializationMetrics = new CanonicalMaterializationMetrics();

module.exports = {
  CanonicalMaterializationMetrics,
  canonicalMaterializationEnabled,
  canonicalMaterializationMetrics,
  canonicalPrewarmEnabled,
  coverageStatusForEnvelope,
  createIdleConversationPrewarmer,
};
