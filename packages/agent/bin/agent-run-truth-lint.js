'use strict';

const fs = require('node:fs');
const path = require('node:path');

// The cutover contract is owned by the runtime, not by this lint script. Reading it here
// (instead of repeating the literals) is what keeps lint and runtime from drifting: the payload
// ships packages/agent/runtime/agent-run-truth-policy.json, while this lint tree stays developer-only.
const runtimePolicy = require('../runtime/agent-run-truth-policy.json');

const REQUIRED_INTEGRITY_KEYS = Object.freeze([
  'missingTerminalEvents',
  'duplicateToolTerminals',
  'committedWithUnmetEvidence',
  'droppedRequiredFollowUps',
  'restartProjectionMismatches',
  'unexplainedShadowMismatches',
]);

const REQUIRED_MINIMUM_OBSERVATIONS = runtimePolicy.cutover.minimumObservations;
const REQUIRED_SCENARIO_CLASSES = Object.freeze([...runtimePolicy.cutover.requiredScenarioClasses]);

const FORBIDDEN_TIME_ONLY_KEYS = new Set([
  'daysElapsed',
  'readyAfterDays',
  'timeOnlyCutover',
  'readyAfterMs',
]);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function findForbiddenTimeFields(value, location = 'manifest', errors = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => findForbiddenTimeFields(item, `${location}[${index}]`, errors));
    return errors;
  }
  if (!isPlainObject(value)) return errors;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_TIME_ONLY_KEYS.has(key)) {
      errors.push(`time-only cutover field is forbidden: ${location}.${key}`);
    }
    findForbiddenTimeFields(child, `${location}.${key}`, errors);
  }
  return errors;
}

function validateMetric(name, value, errors) {
  if (!isPlainObject(value)) {
    errors.push(`performanceBaseline.metrics.${name} must be an object`);
    return;
  }
  for (const field of ['p50', 'p95', 'maxRegressionRatio']) {
    if (!Number.isFinite(value[field]) || value[field] <= 0) {
      errors.push(`performanceBaseline.metrics.${name}.${field} must be a positive number`);
    }
  }
  if (Number.isFinite(value.p50) && Number.isFinite(value.p95) && value.p95 < value.p50) {
    errors.push(`performanceBaseline.metrics.${name}.p95 must be >= p50`);
  }
}

function validatePerformanceBaseline(value, errors) {
  if (value == null) return;
  if (!isPlainObject(value)) {
    errors.push('performanceBaseline must be null or an object');
    return;
  }
  if (typeof value.methodology !== 'string' || !value.methodology.trim()) {
    errors.push('performanceBaseline.methodology is required');
  }
  if (!Number.isSafeInteger(value.sampleCount) || value.sampleCount < 30) {
    errors.push('performanceBaseline.sampleCount must be at least 30');
  }
  if (!isPlainObject(value.metrics)) {
    errors.push('performanceBaseline.metrics must be an object');
    return;
  }
  validateMetric('timeToFirstDurableStateMs', value.metrics.timeToFirstDurableStateMs, errors);
  validateMetric('terminalLatencyMs', value.metrics.terminalLatencyMs, errors);
}

function validateAgentRunTruth(manifest) {
  const errors = [];
  if (!isPlainObject(manifest)) return ['manifest must be an object'];
  if (manifest.schemaVersion !== 1) errors.push('schemaVersion must be exactly 1');

  if (!isPlainObject(manifest.integrity)) {
    errors.push('integrity must be an object');
  } else {
    for (const key of REQUIRED_INTEGRITY_KEYS) {
      if (!Object.hasOwn(manifest.integrity, key)) {
        errors.push(`missing integrity key: ${key}`);
      } else if (manifest.integrity[key] !== 0) {
        errors.push(`integrity.${key} must be exactly 0`);
      }
    }
  }

  if (!isPlainObject(manifest.cutover)) {
    errors.push('cutover must be an object');
  } else {
    if (!Number.isSafeInteger(manifest.cutover.minimumObservations)
      || manifest.cutover.minimumObservations < REQUIRED_MINIMUM_OBSERVATIONS) {
      errors.push(`cutover.minimumObservations must be at least ${REQUIRED_MINIMUM_OBSERVATIONS}`);
    }
    const classes = Array.isArray(manifest.cutover.requiredScenarioClasses)
      ? new Set(manifest.cutover.requiredScenarioClasses)
      : new Set();
    for (const scenarioClass of REQUIRED_SCENARIO_CLASSES) {
      if (!classes.has(scenarioClass)) errors.push(`missing scenario class: ${scenarioClass}`);
    }
    if (classes.size !== REQUIRED_SCENARIO_CLASSES.length) {
      const unknown = [...classes].filter((value) => !REQUIRED_SCENARIO_CLASSES.includes(value));
      for (const scenarioClass of unknown) errors.push(`unknown scenario class: ${scenarioClass}`);
    }
  }

  findForbiddenTimeFields(manifest, 'manifest', errors);
  validatePerformanceBaseline(manifest.performanceBaseline, errors);
  return errors;
}

function loadAgentRunTruth(filePath = path.resolve(__dirname, '../lint/agent-run-truth.json')) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function main(argv = process.argv.slice(2)) {
  const filePath = argv[0] ? path.resolve(argv[0]) : path.resolve(__dirname, '../lint/agent-run-truth.json');
  const errors = validateAgentRunTruth(loadAgentRunTruth(filePath));
  if (errors.length) {
    for (const error of errors) process.stderr.write(`[agent-run-truth-lint] ${error}\n`);
    return 1;
  }
  process.stdout.write('[agent-run-truth-lint] ok\n');
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`[agent-run-truth-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  REQUIRED_INTEGRITY_KEYS,
  REQUIRED_MINIMUM_OBSERVATIONS,
  REQUIRED_SCENARIO_CLASSES,
  findForbiddenTimeFields,
  loadAgentRunTruth,
  main,
  validateAgentRunTruth,
};
