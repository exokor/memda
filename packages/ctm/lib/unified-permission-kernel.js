'use strict';

const {
  createDecisionPlan,
  mergeDecision,
} = require('@memda/shared/permission-kernel');

function traceEntry(name, result) {
  return {
    gate: name,
    outcome: result.outcome || result.decision || 'pass',
    source: result.source || result.decidedBy || name,
    reason: result.reason || '',
  };
}

async function evaluateUnifiedPermission({ envelope, gates = [], defaults = {} } = {}) {
  if (!envelope?.actionHash) throw new TypeError('evaluateUnifiedPermission requires an ActionEnvelope');
  let state = {
    decision: 'allow',
    scope: 'once',
    riskLevel: 'low',
    decidedBy: 'kernel',
    reason: '',
    degraded: false,
    constraints: [],
    ...defaults,
  };
  const trace = [];

  for (const gate of gates) {
    if (!gate || typeof gate.evaluate !== 'function') continue;
    const result = await gate.evaluate(Object.freeze({ ...state })) || { outcome: 'pass' };
    const previousDecision = state.decision;
    const requestedDecision = result.decision || previousDecision;
    const { terminal, outcome, decision, trace: ignoredTrace, ...updates } = result;
    state = {
      ...state,
      ...updates,
      decision: mergeDecision(previousDecision, requestedDecision),
    };
    trace.push(traceEntry(gate.name || 'unnamed', {
      ...result,
      outcome: outcome || (result.decision ? state.decision : 'pass'),
    }));
    if (terminal || state.decision === 'deny') break;
  }

  return createDecisionPlan({ envelope, ...state, trace });
}

module.exports = {
  evaluateUnifiedPermission,
};
