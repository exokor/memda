'use strict';

function enabled(value, fallback = true) {
  if (value == null || value === '') return fallback;
  return !/^(0|false|off|disabled|no)$/i.test(String(value).trim());
}

// Memda's session pane renders through the shared AgentUIPrimitives module.
// CTM_AGENT_UI_SHARED_RENDERER=0 falls back to its own inline renderer.
// hub-desktop-parity: CTM_HUB_DESKTOP_PARITY gates the page
// parts of (paint first) and (box-session composer); default ON, '0' restores the pre-parity page.
function resolveAgentUiFlags(env = process.env) {
  return {
    sharedRenderer: enabled(env.CTM_AGENT_UI_SHARED_RENDERER, true),
    hubDesktopParity: String(env.CTM_HUB_DESKTOP_PARITY || '') !== '0',
  };
}

module.exports = { resolveAgentUiFlags };
