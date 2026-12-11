'use strict';


const CONTROL = Object.freeze({
  package: 'create-memda',
  version: '0.9.33',
  gitHead: 'bcda7adbbb983d086f28ea7df7cdbf7b2f082529',
  integrity: 'sha512-GzM/5szpAXPykq56ANEzNTKY534SEiRkvoCkFo9RLCoLpYX6V0Oj3xyCNDWHu1ciojlxUp0GQdFQgtgBJbQ0Pg==',
});

const CONTROL_LIMITS = Object.freeze({
  maxHostLoad: 0.5,
  maxHostCv: 0.25,
  handler: Object.freeze({ maxP95DeltaMs: 0.25, maxP95Ms: 1, maxP99Ms: 2 }),
  presentation: Object.freeze({ maxP95Ms: 100, maxP99Ms: 200, maxMs: 3000, maxTimeouts: 0 }),
});

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function fixed(value) {
  return finite(value).toFixed(3);
}

function metricNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return NaN;
  if (typeof value === 'string' && !value.trim()) return NaN;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : NaN;
}

function validateControlIdentity(identity) {
  const reasons = [];
  for (const field of ['package', 'version', 'gitHead', 'integrity']) {
    if (String(identity && identity[field] || '') !== CONTROL[field]) {
      reasons.push(`published control ${field} does not match immutable ${CONTROL[field]}`);
    }
  }
  return { valid: reasons.length === 0, reasons };
}

/**
 * npm returns the tarball identity as `dist.integrity`, while the package
 * record owns name/version/gitHead. Keep this conversion here so the runner
 * cannot accidentally certify a cache record that merely resembles the
 * published artifact.
 */
function validatePublishedMetadata(metadata) {
  const identity = {
    package: String(metadata && metadata.name || ''),
    version: String(metadata && metadata.version || ''),
    gitHead: String(metadata && (metadata.gitHead || metadata.githead) || ''),
    integrity: String(metadata && metadata.dist && metadata.dist.integrity || ''),
  };
  const result = validateControlIdentity(identity);
  return { ...result, identity };
}

/**
 * Cross-version comparison deliberately has a very small schema. The old
 * build does not expose server-stage or internal-qos diagnostics, whereas its
 * xterm buffer is the user-visible contract in both versions.
 */
function canonicalizeTrial(row) {
  const source = row && (row.terminalBufferPresentation || row.endToEndPresentation || row.presentation) || {};
  const handler = row && (row.dispatch || row.handler) || {};
  const canonical = {
    hostLoad: metricNumber(row && row.hostLoad),
    handler: {
      p95: metricNumber(handler.p95),
      p99: metricNumber(handler.p99),
    },
    presentation: {
      p95: metricNumber(source.p95),
      p99: metricNumber(source.p99),
      max: metricNumber(source.max),
      timeouts: metricNumber(source.timeouts),
    },
  };
  for (const field of ['performanceQualification', 'historicalExpectations', 'provenance',
    'evidenceSources', 'label', 'trialIndex']) {
    if (row && Object.hasOwn(row, field)) canonical[field] = row[field];
  }
  for (const field of ['completedSamples', 'historical3sMisses', 'timeoutsSemantics',
    'historicalDeadlineMs', 'deadlineEnforcement', 'enforcedTimeouts']) {
    if (Object.hasOwn(source, field)) canonical.presentation[field] = source[field];
  }
  return canonical;
}

function qualificationReasons(rows) {
  const reasons = [];
  const inspect = (evidence, name, seen) => {
    if (!evidence || typeof evidence !== 'object' || seen.has(evidence)) return;
    seen.add(evidence);
    if (Object.hasOwn(evidence, 'performanceQualification')) {
      const marker = evidence.performanceQualification;
      reasons.push(marker === 'UNQUALIFIED'
        ? `${name} performance evidence is explicitly UNQUALIFIED`
        : `${name} has an unsupported performance qualification marker (${typeof marker})`);
    }
    if (evidence.historicalExpectations?.disposition === 'unqualified-historical-budget') {
      reasons.push(`${name} historical budgets are explicitly unqualified report-only evidence`);
    }
    const presentation = evidence.terminalBufferPresentation || evidence.endToEndPresentation || evidence.presentation;
    if (presentation?.deadlineEnforcement === 'UNENFORCED'
        || (typeof presentation?.timeoutsSemantics === 'string' && presentation.timeoutsSemantics.endsWith('report-only'))) {
      reasons.push(`${name} presentation deadlines are explicitly UNENFORCED/report-only`);
    }
    // An aggregated direct result may itself retain its contributing sidecars.
    // Inspect those explicit source boundaries too, without treating raw samples as policy.
    for (const [source, value] of Object.entries(evidence.evidenceSources || {})) {
      inspect(value, `${name}.${source}`, seen);
    }
  };
  rows.forEach((row, index) => inspect(row, `trial ${row.label || index}`, new WeakSet()));
  return reasons;
}

function compareHandlerLatency(control, current, limits = {}) {
  const maxP95DeltaMs = finite(limits.maxP95DeltaMs, CONTROL_LIMITS.handler.maxP95DeltaMs);
  const maxP95Ms = finite(limits.maxP95Ms, CONTROL_LIMITS.handler.maxP95Ms);
  const maxP99Ms = finite(limits.maxP99Ms, CONTROL_LIMITS.handler.maxP99Ms);
  const p95Delta = finite(current?.p95) - finite(control?.p95);
  const reasons = [];
  if (p95Delta > maxP95DeltaMs) {
    reasons.push(`handler p95 delta ${fixed(p95Delta)}ms exceeds ${fixed(maxP95DeltaMs)}ms`);
  }
  if (finite(current?.p95) > maxP95Ms) {
    reasons.push(`handler p95 ${fixed(current.p95)}ms exceeds ${fixed(maxP95Ms)}ms`);
  }
  if (finite(current?.p99) > maxP99Ms) {
    reasons.push(`handler p99 ${fixed(current.p99)}ms exceeds ${fixed(maxP99Ms)}ms`);
  }
  return { pass: reasons.length === 0, reasons };
}

function comparePresentationLatency(current, limits = {}) {
  const maxP95Ms = finite(limits.maxP95Ms, CONTROL_LIMITS.presentation.maxP95Ms);
  const maxP99Ms = finite(limits.maxP99Ms, CONTROL_LIMITS.presentation.maxP99Ms);
  const maxMs = finite(limits.maxMs, CONTROL_LIMITS.presentation.maxMs);
  const maxTimeouts = Math.max(0, finite(limits.maxTimeouts, CONTROL_LIMITS.presentation.maxTimeouts));
  const reasons = [];
  if (finite(current && current.p95) > maxP95Ms) {
    reasons.push(`presentation p95 ${fixed(current.p95)}ms exceeds ${fixed(maxP95Ms)}ms`);
  }
  if (finite(current && current.p99) > maxP99Ms) {
    reasons.push(`presentation p99 ${fixed(current.p99)}ms exceeds ${fixed(maxP99Ms)}ms`);
  }
  if (finite(current && current.max) > maxMs) {
    reasons.push(`presentation max ${fixed(current.max)}ms exceeds ${fixed(maxMs)}ms`);
  }
  if (finite(current && current.timeouts) > maxTimeouts) {
    reasons.push(`presentation deadline misses ${finite(current.timeouts)} exceeds ${maxTimeouts}`);
  }
  return { pass: reasons.length === 0, reasons };
}

function coefficientOfVariation(values) {
  const rows = (values || []).map(value => finite(value, NaN)).filter(Number.isFinite);
  if (!rows.length) return Infinity;
  const mean = rows.reduce((sum, value) => sum + value, 0) / rows.length;
  if (mean === 0) return rows.every(value => value === 0) ? 0 : Infinity;
  const variance = rows.reduce((sum, value) => sum + ((value - mean) ** 2), 0) / rows.length;
  return Math.sqrt(variance) / Math.abs(mean);
}

function worst(rows, field) {
  return Math.max(...rows.map(row => finite(row && row[field])));
}

function requiredNonNegative(row, path, reasons) {
  const parts = path.split('.');
  let value = row;
  for (const part of parts) value = value && typeof value === 'object' ? value[part] : undefined;
  const numeric = metricNumber(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    reasons.push(`trial ${String(row && row.label || 'unknown')} is missing valid ${path}`);
    return false;
  }
  return true;
}

function validateTrialMetrics(rows) {
  const reasons = [];
  for (const row of rows || []) {
    for (const path of [
      'hostLoad',
      'handler.p95', 'handler.p99',
      'presentation.p95', 'presentation.p99', 'presentation.max', 'presentation.timeouts',
    ]) requiredNonNegative(row, path, reasons);
  }
  return { valid: reasons.length === 0, reasons };
}

function evaluateTrialSets(input, limits = {}) {
  const publishedRows = Array.isArray(input && input.published) ? input.published : [];
  const currentRows = Array.isArray(input && input.current) ? input.current : [];
  const reasons = [];
  if (publishedRows.length !== 5 || currentRows.length !== 5) {
    reasons.push(`requires exactly 5 published and 5 current trials; received ${publishedRows.length} and ${currentRows.length}`);
    return { pass: false, status: 'FAIL', reasons };
  }
  for (const [index, row] of [...publishedRows, ...currentRows].entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)
        || !['hostLoad', 'dispatch', 'handler', 'terminalBufferPresentation', 'endToEndPresentation',
          'presentation', 'performanceQualification', 'historicalExpectations', 'evidenceSources']
          .some(field => Object.hasOwn(row, field))) {
      reasons.push(`trial ${row?.label || index} is missing measurement or qualification evidence`);
    }
  }
  if (reasons.length) return { pass: false, status: 'FAIL', reasons };
  const published = publishedRows.map(canonicalizeTrial);
  const current = currentRows.map(canonicalizeTrial);
  const metricCheck = validateTrialMetrics([...published, ...current]);
  const qualification = qualificationReasons([...published, ...current]);
  if (qualification.length) {
    return { pass: false, status: 'NOT-MEASURED', reasons: [...qualification, ...metricCheck.reasons] };
  }
  if (!metricCheck.valid) return { pass: false, status: 'FAIL', reasons: metricCheck.reasons };
  const hostCv = coefficientOfVariation([
    ...published.map(row => row.hostLoad),
    ...current.map(row => row.hostLoad),
  ]);
  const maxHostCv = finite(limits.maxHostCv, 0.25);
  const maxHostLoad = finite(limits.maxHostLoad, CONTROL_LIMITS.maxHostLoad);
  const noisyHost = hostCv > maxHostCv || [...published, ...current].some(row => finite(row && row.hostLoad, Infinity) > maxHostLoad);
  if (hostCv > maxHostCv) reasons.push(`host load CV ${fixed(hostCv)} exceeds ${fixed(maxHostCv)}`);
  if ([...published, ...current].some(row => finite(row && row.hostLoad, Infinity) > maxHostLoad)) {
    reasons.push(`host load exceeds quiet threshold ${fixed(maxHostLoad)}`);
  }
  reasons.push(...compareHandlerLatency({
    p95: worst(published.map(row => row.handler), 'p95'),
    p99: worst(published.map(row => row.handler), 'p99'),
  }, {
    p95: worst(current.map(row => row.handler), 'p95'),
    p99: worst(current.map(row => row.handler), 'p99'),
  }, limits.handler).reasons);
  reasons.push(...comparePresentationLatency({
    p95: worst(current.map(row => row.presentation || {}), 'p95'),
    p99: worst(current.map(row => row.presentation || {}), 'p99'),
    max: worst(current.map(row => row.presentation || {}), 'max'),
    timeouts: current.reduce((sum, row) => sum + finite(row.presentation && row.presentation.timeouts), 0),
  }, limits.presentation).reasons);
  if (noisyHost) return { pass: false, status: 'NOT-MEASURED', reasons, hostCv };
  return { pass: reasons.length === 0, status: reasons.length === 0 ? 'PASS' : 'FAIL', reasons, hostCv };
}

function evaluateControlRun(input, limits = {}) {
  const identity = validateControlIdentity(input && input.control);
  const trials = Array.isArray(input && input.trials) ? input.trials : [];
  const reasons = [...identity.reasons];
  if (trials.length !== 10) reasons.push(`requires exactly 10 alternating trials; received ${trials.length}`);
  for (let index = 0; index < trials.length; index += 1) {
    const expected = index % 2 === 0 ? 'published' : 'candidate';
    if (trials[index]?.label !== expected || Number(trials[index]?.trialIndex) !== index) {
      reasons.push(`trials must alternate published/candidate at index ${index}`);
      break;
    }
  }
  if (reasons.length) return { pass: false, status: 'FAIL', reasons };
  const published = trials.filter(row => row.label === 'published');
  const current = trials.filter(row => row.label === 'candidate');
  return evaluateTrialSets({ published, current }, {
    ...CONTROL_LIMITS,
    ...limits,
    handler: { ...CONTROL_LIMITS.handler, ...(limits.handler || {}) },
    presentation: { ...CONTROL_LIMITS.presentation, ...(limits.presentation || {}) },
  });
}

module.exports = {
  CONTROL,
  CONTROL_LIMITS,
  canonicalizeTrial,
  validateControlIdentity,
  validatePublishedMetadata,
  validateTrialMetrics,
  coefficientOfVariation,
  compareHandlerLatency,
  comparePresentationLatency,
  evaluateControlRun,
  evaluateTrialSets,
};
