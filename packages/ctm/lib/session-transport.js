'use strict';

//
// The one predicate for "this session speaks the Agent Client Protocol on pipes and has no PTY"
// (today the DeepSeek Harness). Required from the prompt lane (lib/acp/dsh-prompt-lane.js), the
// snapshot redirect (lib/ws/state-sync.js) and server.js's approval-executor seam.
//
// PTY-shaped status code (lib/session-status-runtime.js) deliberately does NOT skip ACP sessions:
// they own a status ledger fed by turn evidence, which is how their chip reads running/needs-you/idle.

/** A session driven over the Agent Client Protocol (child on pipes, no terminal). */
function isAcpSession(session) {
  return session?.transport === 'acp';
}

module.exports = { isAcpSession };
