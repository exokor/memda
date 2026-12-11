'use strict';

// Classifies an activation `source` (see the
// ACTIVATION_SOURCES enum in session-lifecycle.js) into the coarse origin the
// priority lanes key off of — did a person click/type something ('user-click')
// or did CTM wake/refresh a session on its own ('background')? Reuses the
// existing source enum instead of threading a brand-new tag through every
// call site from scratch: 'source' already distinguishes exactly this.
//
// Unrecognized/unknown sources default to 'user-click' — the safe default is
// to treat an unrecognized trigger as something a human is waiting on, never
// to silently deprioritize it behind background work.
const BACKGROUND_ACTIVATION_SOURCES = new Set(['auto-resume', 'prewarm', 'snapshot', 'reflow']);

function activationOriginForSource(source) {
  return BACKGROUND_ACTIVATION_SOURCES.has(String(source || '').trim()) ? 'background' : 'user-click';
}

module.exports = { activationOriginForSource, BACKGROUND_ACTIVATION_SOURCES };
