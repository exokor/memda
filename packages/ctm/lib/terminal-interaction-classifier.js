'use strict';

// Extracted from lib/terminal-interaction-policy.js.
// classifyTerminalInteraction has no dependency on wait-state semantics (only on
// workers/state-detectors) — it was trapped in the same file as
// selectionCardForViewport, which DOES need wait-state.js (via a lazy require, to defer
// the cycle at load time). wait-state.js in turn requires classifyTerminalInteraction at
// module top level, so the pair formed a 2-file cycle. wait-state.js now requires this
// leaf instead; lib/terminal-interaction-policy.js re-exports it unchanged for every other
// caller.

const { getStateDetector } = require('../workers/state-detectors');

function stripAnsi(value) {
  return String(value || '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

function classifyTerminalInteraction({ providerId, viewportText } = {}) {
  const detector = getStateDetector(providerId);
  try {
    const interaction = typeof detector.detectInteractionOwnership === 'function'
      ? detector.detectInteractionOwnership(stripAnsi(viewportText))
      : null;
    if (interaction && interaction.owner && interaction.type) return interaction;
  } catch { /* provider ownership is best-effort; default to no special owner */ }
  return { owner: 'none', type: 'none' };
}

module.exports = {
  stripAnsi,
  classifyTerminalInteraction,
};
