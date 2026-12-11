'use strict';

// The ONE
// harness -> agent table. The harness alias (what a caller names: 'claude-code', 'codex-cli',
// 'dsh-acp') and the agent (what the worker CLI actually is, and what `helper_outcomes.agent`
// stores: 'claude', 'codex', 'dsh') are not the same string, and treating one as the other is
// exactly how every `delegate_route_decisions` row read `{"candidates":[]}`: the stats filter ran
// `AND agent = 'claude-code'` against a column that never holds it.
//
// Before this module the map existed once, inline in llm/worker-mcp-routing.js; it lives here so
// the store, the router and the worker-mcp normalizer read one table (dependency lint: this module
// imports nothing).

const HARNESS_AGENT = Object.freeze({ 'claude-code': 'claude', 'codex-cli': 'codex', 'dsh-acp': 'dsh' });
const KNOWN_AGENTS = Object.freeze(new Set(Object.values(HARNESS_AGENT)));

/**
 * The `agent` value a stats filter should use, or `''` for "no filter". `agent` is read first (the
 * caller said what it meant), then `harness`; each supplied value is resolved by its OWN vocabulary,
 * so a harness alias maps and an agent passes through, whichever field carried it -- the earlier
 * callers that put an agent name in `harness` keep working. A value in NEITHER vocabulary is
 * skipped, and if neither field resolves, the result is '' (all agents): a filter that matches zero
 * rows because of a vocabulary mismatch is never the right answer. The unknown-input direction is
 * deliberately "no filter", never "no data".
 * @param {{agent?:string, harness?:string}} [input]
 * @returns {string} a known agent ('claude' | 'codex' | 'dsh'), or '' for no filter
 */
function agentFilterOf({ agent, harness } = {}) {
  for (const value of [agent, harness]) {
    if (typeof value !== 'string' || value === '') continue;
    if (KNOWN_AGENTS.has(value)) return value;
    if (Object.prototype.hasOwnProperty.call(HARNESS_AGENT, value)) return HARNESS_AGENT[value];
  }
  return '';
}

module.exports = { HARNESS_AGENT, KNOWN_AGENTS, agentFilterOf };
