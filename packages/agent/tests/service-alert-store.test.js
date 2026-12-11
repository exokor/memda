'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const alerts = require('../lib/service-alert-store');

function fakeBrain() {
  let value = '';
  return {
    getKv: () => value,
    setKv: (_key, next) => { value = next; },
  };
}

test('service alert store deduplicates by service and type while preserving the latest row', async () => {
  const brain = fakeBrain();
  await alerts.addServiceAlert(brain, { service: 'ai_provider', type: 'timeout', message: 'first' }, {
    now: () => 1,
  });
  await alerts.addServiceAlert(brain, { service: 'ai_provider', type: 'timeout', message: 'second' }, {
    now: () => 2,
  });
  assert.deepEqual(alerts.getServiceAlerts(brain).map(row => row.message), ['second']);
});

test('provider recovery clears only matching transient alerts', async () => {
  const brain = fakeBrain();
  await alerts.addServiceAlert(brain, {
    service: 'ai_provider', type: 'ai_provider:anthropic:timeout', message: 'network timeout',
    provider: 'anthropic', model: 'claude', provider_error: { type: 'timeout' },
  });
  await alerts.addServiceAlert(brain, {
    service: 'ai_provider', type: 'ai_provider:anthropic:auth', message: 'auth failed',
    provider: 'anthropic', model: 'claude', provider_error: { type: 'auth_error' },
  });
  const result = await alerts.clearRecoveredProviderAlerts(brain, {
    provider: 'anthropic', model: 'claude',
  });
  assert.equal(result.cleared, 1);
  assert.deepEqual(alerts.getServiceAlerts(brain).map(row => row.provider_error.type), ['auth_error']);
});
