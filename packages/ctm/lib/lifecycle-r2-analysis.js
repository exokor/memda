'use strict';

function _metricNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function _numbers(values) {
  const clean = [];
  for (const value of values || []) {
    const parsed = _metricNumber(value);
    if (parsed != null) clean.push(parsed);
  }
  return clean;
}

function mean(values) {
  const clean = _numbers(values);
  return clean.length ? clean.reduce((sum, value) => sum + value, 0) / clean.length : 0;
}

function percentile(values, ratio) {
  const clean = _numbers(values).sort((a, b) => a - b);
  if (!clean.length) return 0;
  return clean[Math.min(clean.length - 1, Math.max(0, Math.ceil(clean.length * ratio) - 1))];
}

function variance(values) {
  const clean = _numbers(values);
  if (clean.length < 2) return 0;
  const average = mean(clean);
  return clean.reduce((sum, value) => sum + ((value - average) ** 2), 0) / (clean.length - 1);
}

function analyzeShadow(input = {}) {
  const summary = input.shadow || input;
  const candidates = Math.max(0, Number(summary.candidates) || 0);
  const falsePositives = Math.max(0, Number(summary.falsePositives) || 0);
  const projectedReclaimMB = Math.max(0, Number(summary.projectedReclaimMB) || 0);
  const observationHours = Math.max(0, Number(input.observationHours ?? summary.observationHours) || 0);
  const falsePositiveRate = candidates ? falsePositives / candidates : 0;
  const gatePass = observationHours >= 72 && candidates > 0
    && falsePositiveRate < 0.10 && projectedReclaimMB > 2048;
  return {
    candidates,
    falsePositives,
    falsePositiveRate,
    projectedReclaimMB,
    observationHours,
    gatePass,
    decision: gatePass ? 'PASS' : 'HOLD',
  };
}

function analyzeParkJournal(records = [], options = {}) {
  const cohort = options.cohort == null ? '' : String(options.cohort);
  const rows = (Array.isArray(records) ? records : [])
    .filter(row => row && ['park', 'would-park'].includes(row.event))
    .filter(row => !cohort || String(row.cohort || '') === cohort);
  const byReason = {};
  let falsePositives = 0;
  for (const row of rows) {
    const reason = String(row.reason || 'unknown');
    const reactivatedWithinMs = _metricNumber(row.reactivatedWithinMs);
    const falsePositive = row.reactivatedWithin15m === true
      || (reactivatedWithinMs != null && reactivatedWithinMs >= 0 && reactivatedWithinMs <= 15 * 60_000);
    if (!byReason[reason]) byReason[reason] = { candidates: 0, falsePositives: 0, falsePositiveRate: 0 };
    byReason[reason].candidates += 1;
    if (falsePositive) {
      falsePositives += 1;
      byReason[reason].falsePositives += 1;
    }
  }
  for (const summary of Object.values(byReason)) {
    summary.falsePositiveRate = summary.candidates
      ? summary.falsePositives / summary.candidates
      : 0;
  }
  const candidates = rows.length;
  const falsePositiveRate = candidates ? falsePositives / candidates : 0;
  return {
    candidates,
    falsePositives,
    falsePositiveRate,
    byReason,
    gatePass: candidates > 0 && falsePositiveRate < 0.10,
    decision: candidates > 0 && falsePositiveRate < 0.10 ? 'PASS' : 'HOLD',
  };
}

const WAKE_PHASES = {
  spawn: ['admitted', 'spawned'],
  firstOutput: ['spawned', 'firstOutput'],
  tuiPaint: ['firstOutput', 'tuiPainted'],
  promptReady: ['tuiPainted', 'promptReady'],
  total: ['admitted', 'promptReady'],
};

function _phaseValues(rows, start, end) {
  return _numbers(rows.map(row => {
    const startAt = _metricNumber(row?.phases?.[start]);
    const endAt = _metricNumber(row?.phases?.[end]);
    return startAt != null && endAt != null && endAt >= startAt
      ? endAt - startAt
      : NaN;
  }));
}

function _summary(values) {
  return { mean: mean(values), p50: percentile(values, 0.5), p95: percentile(values, 0.95), count: values.length };
}

function _armSummary(rows) {
  const promptReady = _numbers(rows.map(row => row.promptReadyMs));
  const firstOutput = _numbers(rows.map(row => row.firstOutputMs));
  const phases = {};
  for (const [name, [start, end]] of Object.entries(WAKE_PHASES)) phases[name] = _summary(_phaseValues(rows, start, end));
  return {
    count: promptReady.length,
    classifiedCount: rows.length,
    promptReady: _summary(promptReady),
    firstOutput: _summary(firstOutput),
    phases,
    _promptReady: promptReady,
  };
}

function _phaseComparison(normalRows, mcpFreeRows, name) {
  const [start, end] = WAKE_PHASES[name];
  const normalValues = _phaseValues(normalRows, start, end);
  const mcpFreeValues = _phaseValues(mcpFreeRows, start, end);
  const deltaMs = mean(normalValues) - mean(mcpFreeValues);
  const standardError = Math.sqrt(
    (variance(normalValues) / Math.max(1, normalValues.length))
    + (variance(mcpFreeValues) / Math.max(1, mcpFreeValues.length)),
  );
  return {
    normal: _summary(normalValues),
    mcpFree: _summary(mcpFreeValues),
    deltaMs,
    ci95: [deltaMs - (1.96 * standardError), deltaMs + (1.96 * standardError)],
  };
}

function analyzeMcpWakeExperiment(input = {}) {
  const rows = Array.isArray(input.rows) ? input.rows.filter(row => row && row.outcome === 'prompt-ready') : [];
  const safePerSessionToolContract = input.safePerSessionToolContract === true;
  const providers = {};
  for (const provider of [...new Set(rows.map(row => String(row.provider || 'unknown')))].sort()) {
    const normalRows = rows.filter(row => String(row.provider || 'unknown') === provider && row.arm === 'normal');
    const mcpFreeRows = rows.filter(row => String(row.provider || 'unknown') === provider && row.arm === 'mcp-free');
    const normal = _armSummary(normalRows);
    const mcpFree = _armSummary(mcpFreeRows);
    const deltaMs = normal.promptReady.mean - mcpFree.promptReady.mean;
    const standardError = Math.sqrt(
      (variance(normal._promptReady) / Math.max(1, normal._promptReady.length))
      + (variance(mcpFree._promptReady) / Math.max(1, mcpFree._promptReady.length)),
    );
    const ci95 = [deltaMs - (1.96 * standardError), deltaMs + (1.96 * standardError)];
    const relativeReduction = normal.promptReady.mean > 0 ? deltaMs / normal.promptReady.mean : 0;
    const enoughSamples = normal.count >= 20 && mcpFree.count >= 20;
    const dominantMcpShare = enoughSamples && relativeReduction >= 0.50 && ci95[0] > 0;
    const phases = Object.fromEntries(
      Object.keys(WAKE_PHASES).map(name => [name, _phaseComparison(normalRows, mcpFreeRows, name)]),
    );
    delete normal._promptReady;
    delete mcpFree._promptReady;
    providers[provider] = {
      normal,
      mcpFree,
      deltaPromptReadyMs: deltaMs,
      deltaPromptReadyCi95: ci95,
      relativeReduction,
      enoughSamples,
      dominantMcpShare,
      phases,
      decision: dominantMcpShare && safePerSessionToolContract ? 'GO' : 'NO_GO',
    };
  }
  return {
    safePerSessionToolContract,
    providers,
    decision: Object.keys(providers).length > 0
      && Object.values(providers).every(result => result.decision === 'GO')
      ? 'GO'
      : 'NO_GO',
  };
}

module.exports = { analyzeMcpWakeExperiment, analyzeParkJournal, analyzeShadow, mean, percentile };
