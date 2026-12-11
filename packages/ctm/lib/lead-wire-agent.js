'use strict';
// The CLI wire a lead agent speaks to CTM's model proxy. OpenCode leads and OpenCode's routed
// workers both use the Anthropic Messages face, so route servability is asked of 'claude'.
// This is the ONE rule: public/js/session-model-picker.js mirrors it as `leadWireAgent` for the
// Lead AND Delegate tabs, and tests pin the two bodies equal.
function leadWireAgent(agent) { return agent === 'opencode' ? 'claude' : agent; }
module.exports = { leadWireAgent };
