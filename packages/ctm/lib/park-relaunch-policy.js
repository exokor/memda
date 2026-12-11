'use strict';
// A relaunch park ends a session's process only to start the SAME session again (a model switch,
// its source recovery, an agent-bundle refresh). It reclaims nothing, so protections that exist to
// stop CTM reclaiming a session do not apply. Design: .
const RELAUNCH_PROTECTION_POLICY = Object.freeze({
  'pinned': 'ignore',
  'draft': 'refuse', 'not-resumable': 'refuse', 'not-parkable-class': 'refuse', 'not-live': 'refuse',
  'running': 'wait', 'waiting-input': 'wait', 'cpu-active': 'wait', 'pty-output': 'wait',
  'visibility-grace': 'wait', 'restore': 'wait', 'approval': 'wait', 'input': 'wait',
  'queue': 'wait', 'queue-unknown': 'wait', 'composer-unknown': 'wait', 'active-tab': 'wait',
  'mru': 'wait', 'background-shell': 'wait', 'recent-activity': 'wait', 'cooldown': 'wait',
  'idle-threshold': 'wait', 'disconnect-dwell': 'wait',
});
const RELAUNCH_REFUSING_PROTECTIONS = new Set(Object.keys(RELAUNCH_PROTECTION_POLICY)
  .filter((p) => RELAUNCH_PROTECTION_POLICY[p] === 'refuse'));
// applyRelaunchPolicy(decision) -> NEW object
//   { ...decision, eligible: protections.length === 0, protections: <decision.protections without 'ignore' entries>, ignored: [<removed>] }
//   An unknown protection (not in the table) is KEPT (fail closed). The input object is not mutated.
function applyRelaunchPolicy(decision) {
  const protections = Array.isArray(decision?.protections) ? decision.protections : [];
  const kept = [];
  const ignored = [];
  for (const protection of protections) {
    if (RELAUNCH_PROTECTION_POLICY[protection] === 'ignore') ignored.push(protection);
    else kept.push(protection);
  }
  return { ...decision, eligible: kept.length === 0, protections: kept, ignored };
}

module.exports = { RELAUNCH_PROTECTION_POLICY, RELAUNCH_REFUSING_PROTECTIONS, applyRelaunchPolicy };
