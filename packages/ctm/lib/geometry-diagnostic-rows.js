'use strict';

// Small pure builders/guards for the geometry + visibility report-only
// diagnostic rows, extracted out of server.js so the ratcheted file only gains call lines.
// Nothing here changes any gate or decision — every function is a row-shape builder or a
// side-effect-free routing predicate.

// One shape for the `pty-resize-applied` diagnostic, fired from every site that
// actually writes a SIGWINCH to the pty (the sole mirror-writer `_applyPrimaryPtyResize` plus its
// two documented bypasses). `site` names the caller so the silent-resize gap
// becomes attributable per call site instead of one undifferentiated event name.
function buildPtyResizeAppliedDetail({ site, cols, rows, intent } = {}) {
  return {
    site: String(site || 'unknown').slice(0, 60),
    cols: Math.max(0, Number(cols) || 0),
    rows: Math.max(0, Number(rows) || 0),
    ...(intent ? { intent: String(intent).slice(0, 40) } : {}),
  };
}

// `geometry-forced-convergence` gains a per-session oscillation count -- how many times
// convergence was forced since the lease was last subscribed/revoked. Stored on the session
// object (server-side runtime state, not a client field) so no new registry surface is created.
function incrementForcedConvergenceOscillation(session) {
  if (!session) return 0;
  const next = Math.max(0, Number(session._geometryForcedConvergenceOscillation) || 0) + 1;
  session._geometryForcedConvergenceOscillation = next;
  return next;
}

function resetForcedConvergenceOscillation(session) {
  if (!session) return;
  session._geometryForcedConvergenceOscillation = 0;
}

// The
// visibility-contradiction-expired/visibility-expired-contradicted diagnostics and their
// recordSource/hiddenForMs helpers are deleted with lib/client-visibility.js -- the server
// infers nothing about a client any more.

module.exports = {
  buildPtyResizeAppliedDetail,
  incrementForcedConvergenceOscillation,
  resetForcedConvergenceOscillation,
};
