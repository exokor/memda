'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  REQUIRED_INTEGRITY_KEYS,
  REQUIRED_SCENARIO_CLASSES,
  validateAgentRunTruth,
} = require('../bin/agent-run-truth-lint');

function validManifest() {
  return {
    schemaVersion: 1,
    integrity: Object.fromEntries(REQUIRED_INTEGRITY_KEYS.map((key) => [key, 0])),
    cutover: {
      minimumObservations: 200,
      requiredScenarioClasses: [...REQUIRED_SCENARIO_CLASSES],
    },
    performanceBaseline: null,
  };
}

test('accepts the checked-in pre-baseline truth manifest', () => {
  assert.deepEqual(validateAgentRunTruth(validManifest()), []);
});

test('fails closed on missing or non-zero integrity gates', () => {
  const missing = validManifest();
  delete missing.integrity.missingTerminalEvents;
  assert.match(validateAgentRunTruth(missing).join('\n'), /missing integrity key: missingTerminalEvents/);

  const nonZero = validManifest();
  nonZero.integrity.duplicateToolTerminals = 1;
  assert.match(validateAgentRunTruth(nonZero).join('\n'), /duplicateToolTerminals must be exactly 0/);
});

test('requires volume and every representative scenario class', () => {
  const tooSmall = validManifest();
  tooSmall.cutover.minimumObservations = 199;
  assert.match(validateAgentRunTruth(tooSmall).join('\n'), /minimumObservations must be at least 200/);

  const incomplete = validManifest();
  incomplete.cutover.requiredScenarioClasses.pop();
  assert.match(validateAgentRunTruth(incomplete).join('\n'), /missing scenario class: completion-verification/);
});

test('rejects elapsed-time cutover shortcuts at any depth', () => {
  for (const key of ['daysElapsed', 'readyAfterDays', 'timeOnlyCutover']) {
    const manifest = validManifest();
    manifest.cutover[key] = 7;
    assert.match(validateAgentRunTruth(manifest).join('\n'), /time-only cutover field is forbidden/);
  }
});

test('allows null baseline before qualification and validates a measured baseline', () => {
  const measured = validManifest();
  measured.performanceBaseline = {
    methodology: '30 isolated local-provider runs on the checked-in outcome corpus',
    sampleCount: 30,
    metrics: {
      timeToFirstDurableStateMs: { p50: 12, p95: 25, maxRegressionRatio: 1.2 },
      terminalLatencyMs: { p50: 80, p95: 140, maxRegressionRatio: 1.2 },
    },
  };
  assert.deepEqual(validateAgentRunTruth(measured), []);

  measured.performanceBaseline.sampleCount = 1;
  assert.match(validateAgentRunTruth(measured).join('\n'), /sampleCount must be at least 30/);
});
