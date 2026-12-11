'use strict';

// CLI auto-fallback policy. An AUTOMATIC hop to claude-code / codex only fires for a
// CLI runtime that is a listed fallback route. Fails CLOSED: no brain, an
// unreadable list, or no listed CLI route all mean "no hop" (there is no
// "no authority" exemption). An explicit user pin to a CLI runtime never
// reaches this module — callers decide that before asking.

const listedRoutes = require('../lib/listed-routes');

// The runner runCliFallback will actually spawn for this run.
function cliRunnerIdFor(opts = {}, fromProvider = '') {
  return opts.agentRunner || opts.agent_runner || (fromProvider === 'codex-cli' ? 'codex' : 'claude-code');
}

// The object the stored fallback list is READ from. Production entries pass very
// different `brain` values (none at all from CodingRunController; a three-writer
// object from chat's start_coding; the brain module elsewhere), so a passed brain
// is used only if it can read the policy; otherwise the process's brain
// capabilities, obtained exactly as llm/client.js getDefaultClient does. null
// (=> callers fail closed) when neither can.
function resolveRoutingBrain(brain) {
  if (brain && typeof brain.getModelRoutingPolicy === 'function') return brain;
  try {
    const capabilities = require('../lib/brain-events').getBrainCapabilities();
    return capabilities && typeof capabilities.getModelRoutingPolicy === 'function' ? capabilities : null;
  } catch { return null; /* expected: brain.js not loaded in this process — no authority to read, fail closed */ }
}

function isCliRouteListed(brain, runnerId) {
  return listedRoutes.isCliRouteListedFromBrain(resolveRoutingBrain(brain), runnerId, require('../llm/routing-policy').getFallbackRoutes);
}

function shouldAutoFallbackToCli({ opts = {}, explicitProvider = false, requestedTools = [], brain, fromProvider = '' } = {}) {
  if (opts._cliFallbackAttempt) return false;
  if (opts.allowCliFallback === false) return false;
  if (explicitProvider && opts.allowCliFallback !== true) return false;
  if (Array.isArray(requestedTools) && requestedTools.length === 0) return false;
  return isCliRouteListed(brain, cliRunnerIdFor(opts, fromProvider));
}

module.exports = { shouldAutoFallbackToCli, isCliRouteListed, cliRunnerIdFor, resolveRoutingBrain };
