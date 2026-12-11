'use strict';

// ONE home for the native-lead-model rule, so the two writers that used to disagree about it
// cannot drift again: the lead-model switch (`lib/lead-model-switch-runtime.js`) and the staffing
// write/read path (`lib/program/staffing.js`).
//
// The rule: a Claude alias or a `claude-*` id always runs NATIVELY for a lead — it must come from the
// native rows, never from a routed gateway. The switch has always refused a routed native pick
// (`native_model` / `lead_route_invalid`); a staffing row could still store one, and the lane then
// re-requested an impossible route until it gave up and stayed on the economy model. Both writers now
// ask this predicate.
//
// A leaf: it requires only the shared alias vocabulary, so it introduces no require cycle.

// The alias list the predicate needs, kept aligned with the supported Claude CLI vocabulary.
const { CLAUDE_ALIASES } = require('./claude-model-selection-vocabulary');

// A Claude alias or claude-* id always runs NATIVELY for a lead; the same holds on Codex for
// an id in the CLI's own model/list (the caller decides that by passing the codex CLI's ids). Such a
// pick must come from the native rows, not the gateway.
function isNativeLeadModel(agent, modelId) {
  const id = String(modelId || '').trim().replace(/\[[^\]]*\]$/, '').trim().toLowerCase();
  if (!id) return false;
  if (agent === 'claude') return CLAUDE_ALIASES.includes(id) || id.startsWith('claude-');
  return false;
}

module.exports = { isNativeLeadModel, CLAUDE_ALIASES };
