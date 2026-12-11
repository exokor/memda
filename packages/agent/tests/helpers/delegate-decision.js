'use strict';

// The
// decision-record helpers and the precedence-table fixtures shared by
// tests/worker-delegate-args.test.js and tests/worker-delegate-args-route-decision.test.js.

const { decideRouteRecord } = require('../../llm/delegate-router');

const tableListing = {
  default: { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: ['claude'] },
  routes: [
    { route: 'anthropic-oauth', model: 'claude-sonnet-5', models: ['claude-sonnet-5'], agents: ['claude'] },
    { route: 'zai-default', model: 'glm-5.1', models: ['glm-5.1', 'glm-5.2', 'glm-5.3'], agents: ['claude', 'codex'], type: 'zai' },
  ],
};
const SESSION_PICKS = {
  none: null,
  routed: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' },
  native: { lane: 'native', model: 'session-native-model' },
};
const DEFAULT_PICKS = {
  none: null,
  routed: { lane: 'routed', model: 'glm-5.1', route_id: 'zai-default' },
  native: { lane: 'native', model: 'default-native-model' },
};
const VENDOR_MODEL = { claude: 'sonnet', codex: 'gpt-5.6-terra' };


// EVERY ok:true resolution now also carries its decision
// record and a `chosen.reason` that starts with champion or override. The rule itself is
// pinned with literal expectations by the fixtures below and by tests/delegate-route-decision.test.js;
// this helper only keeps the older complete-object assertions complete, with the champion (the folded
// ladder pair) named per call site -- the vendor rung when the call gave no ladder at all.
function withDecision(base, { champion, explicit = base.source === 'explicit', routeReason = '' } = {}) {
  const decision = decideRouteRecord({
    champion: champion || { route: base.route, model: base.model },
    chosen: { route: base.route, model: base.model, reason: base.chosen && base.chosen.reason },
    explicit,
    routeReason,
  });
  return { ...base, chosen: { ...(base.chosen || {}), reason: decision.chosen_reason }, route_decision: decision };
}

/** The champion a call with no stored ladder folds to: the agent's vendor rung (never a route). */
function vendorChampion(agent) {
  return { route: '', model: VENDOR_MODEL[agent === 'codex' ? 'codex' : 'claude'] };
}

module.exports = { withDecision, vendorChampion, tableListing, SESSION_PICKS, DEFAULT_PICKS, VENDOR_MODEL };
