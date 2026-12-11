(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TerminalSurfaceResumePolicy = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function decideTerminalSurfaceResume(facts = {}) {
    if (facts.hasLiveSurface && facts.explicitRecovery) return 'keyframe';
    if (facts.hasLiveSurface && facts.stateSyncCurrent) return 'none';
    if (facts.bootstrapRequired) return 'bootstrap';
    return facts.hasLiveSurface ? 'keyframe' : 'none';
  }

  return { decideTerminalSurfaceResume };
}));
