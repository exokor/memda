'use strict';

// Terminal interaction ownership is separate from wait-state semantics. Both an
// agent-authored question and a provider settings overlay are "choices", but only
// the former may ask CTM to converge a clean snapshot. Provider overlays are part
// of the CLI's live TUI and must remain exclusively frame-owned.

// classifyTerminalInteraction (and its
// stripAnsi helper) moved to lib/terminal-interaction-classifier.js — that function has no
// dependency on wait-state.js and is what wait-state.js itself needs, so the cycle was
// entirely this file's business (selectionCardForViewport, below) reaching back into
// wait-state.js. Re-exported here unchanged for every existing caller.
const { stripAnsi, classifyTerminalInteraction } = require('./terminal-interaction-classifier');

function selectionCardForViewport({ providerId, viewportText } = {}) {
  const clean = stripAnsi(viewportText);
  if (!clean.trim()) return null;
  const interaction = classifyTerminalInteraction({ providerId, viewportText: clean });
  if (interaction.owner === 'provider') return null;

  // Lazy imports avoid a module cycle: wait-state uses the ownership classifier,
  // while this convergence policy composes wait-state with card fingerprints.
  const approvalAgent = require('../approval-agent');
  if (approvalAgent.isPlanApprovalPrompt(clean)) {
    return {
      fp: approvalAgent.planCardFingerprint(clean),
      reason: 'plan',
      owner: 'agent',
    };
  }
  const { evaluateWaitState } = require('./wait-state');
  const state = evaluateWaitState({ providerId, viewportText: clean });
  if ((state.kind === 'choice' || state.kind === 'approval') && state.owner !== 'provider') {
    return {
      fp: approvalAgent.cardTextFingerprint(clean),
      reason: state.kind,
      owner: 'agent',
    };
  }
  return null;
}

module.exports = {
  classifyTerminalInteraction,
  selectionCardForViewport,
};
