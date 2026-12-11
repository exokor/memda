'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CODING_AGENT_WORKFLOW_ROUTING_ENV,
  resolveWorkflowRoutingPolicy,
} = require('../lib/workflow-routing-policy');

test('workflow routing stays enabled for Memda and disabled for coding agents by default', () => {
  assert.deepEqual(resolveWorkflowRoutingPolicy({}), {
    memda: true,
    codingAgents: false,
  });
});

test('coding-agent workflow routing requires an explicit opt-in', () => {
  for (const value of ['1', 'true', 'YES', 'on']) {
    assert.equal(resolveWorkflowRoutingPolicy({
      [CODING_AGENT_WORKFLOW_ROUTING_ENV]: value,
    }).codingAgents, true);
  }
  for (const value of ['', '0', 'false', 'off', 'unexpected']) {
    assert.equal(resolveWorkflowRoutingPolicy({
      [CODING_AGENT_WORKFLOW_ROUTING_ENV]: value,
    }).codingAgents, false);
  }
});
