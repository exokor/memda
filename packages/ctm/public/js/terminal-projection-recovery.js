(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TerminalProjectionRecovery = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Delivery-path reset: the 'rebuild-projection' rung (a detached-candidate rebuild) is deleted --
  // nothing has consumed its promotion since _applyDetachedProjectionRecoveryFrame was deleted, so a
  // rebuild attempt was a guaranteed dead end that could still allocate a detached xterm.
  // 'terminal_apply_gap' and the never-produced 'xterm_parse_stall' now fall through to 'diagnostic'
  // (report only).
  function recoveryDecision(input) {
    const facts = input || {};
    switch (String(facts.reason || '')) {
      case 'output_transport_stall': return { action: 'keyframe' };
      case 'xterm_render_stall': return { action: 'recreate-renderer' };
      case 'renderer_loss': return { action: 'recreate-renderer' };
      default: return { action: 'diagnostic' };
    }
  }

  function confirmRecovery(previous, reasonValue, thresholdValue) {
    const reason = String(reasonValue || 'unknown');
    const threshold = Math.max(1, Number(thresholdValue) || 2);
    const prior = previous && previous.reason === reason ? previous : { reason, count: 0 };
    const state = { reason, count: Math.max(0, Number(prior.count) || 0) + 1 };
    return { confirmed: state.count >= threshold, state };
  }

  return { recoveryDecision, confirmRecovery };
});
