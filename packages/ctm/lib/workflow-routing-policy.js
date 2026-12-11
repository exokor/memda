'use strict';

const { registerFlag, boolFlag } = require('./env-flags');

const CODING_AGENT_WORKFLOW_ROUTING_ENV = 'CTM_ENABLE_CODING_AGENT_WORKFLOW_ROUTING';

registerFlag(CODING_AGENT_WORKFLOW_ROUTING_ENV, {
  kind: 'bool',
  default: false,
  desc: 'Route coding-agent turns through workflow routing. Opt-in.',
  expires: null,
});

// Preserved for the injected-env branch below (its truthy-token set matches
// boolFlag exactly, so the two agree whenever a real value is present).
function envFlagEnabled(value) {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim());
}

function resolveWorkflowRoutingPolicy(env = process.env) {
  return {
    memda: true,
    codingAgents: env === process.env
      ? boolFlag(CODING_AGENT_WORKFLOW_ROUTING_ENV, false)
      : envFlagEnabled(env[CODING_AGENT_WORKFLOW_ROUTING_ENV]),
  };
}

module.exports = {
  CODING_AGENT_WORKFLOW_ROUTING_ENV,
  resolveWorkflowRoutingPolicy,
};
