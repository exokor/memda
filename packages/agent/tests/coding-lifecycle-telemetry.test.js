'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { CodingRunController } = require('../coding/coding-run-controller');
const { createCodingLifecycleTelemetry } = require('../coding/lifecycle-telemetry');

test('Memda production lifecycle sink forwards only the strict privacy projection', () => {
  const records = [];
  const telemetry = createCodingLifecycleTelemetry({ track: (name, value) => records.push({ name, value }) });
  telemetry.emit({ type: 'interaction.requested', interactionId: 'secret-interaction', goalId: 'secret-goal',
    attemptNo: 1, tool: 'external', kind: 'external_auth', source: 'connector',
    completionMode: 'exact_continuation', password: 'must-not-leak' });
  telemetry.increment('auth_retry_count', 1, { browserMode: 'none', source: 'connector', token: 'must-not-leak' });
  assert.equal(records[0].name, 'coding_lifecycle_interaction_requested');
  assert.match(records[0].value.interactionId, /^[a-f0-9]{64}$/);
  assert.equal(records[1].name, 'coding_lifecycle_metric_auth_retry_count');
  assert.doesNotMatch(JSON.stringify(records), /secret|password|token|must-not-leak/i);
});

test('CodingRunController wires one lifecycle sink into GoalController and ExternalAuthResolver', () => {
  const emitted = [];
  const telemetry = { emit: (event) => emitted.push(event), increment() {}, observe() {} };
  let options;
  const controller = new CodingRunController({
    runAgentLoop: async () => ({}), lifecycleTelemetry: telemetry,
    goalControllerFactory: (value) => { options = value; return { marker: true }; },
  });
  assert.equal(controller.externalAuthResolver.telemetry, telemetry);
  assert.equal(controller._goalController('session-1').marker, true);
  options.onTelemetry({ type: 'outcome.projected' });
  assert.deepEqual(emitted, [{ type: 'outcome.projected' }]);
});
