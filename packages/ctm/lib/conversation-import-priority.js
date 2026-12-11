'use strict';

const INTERACTIVE_REASON_PATTERNS = [
  /^session-rows-/,
  /^conversation-cache-/,
  /^conversation-db-cache-miss$/,
  /^memda-session-rows-/,
];

function isInteractiveConversationImportReason(reason) {
  const text = String(reason || '').trim();
  return INTERACTIVE_REASON_PATTERNS.some((pattern) => pattern.test(text));
}

function targetedConversationImportPriority(reason, options = {}) {
  const text = String(reason || '').trim();
  if (/^memda-file-(?:change|new)$/.test(text)
      && (options.runningTurn === true || options.focusedViewer === true)) {
    return 'high';
  }
  const explicit = String(options.priority || '').trim().toLowerCase();
  if (explicit === 'low') return 'low';
  if (explicit === 'high' || explicit === 'normal' || explicit === 'interactive') return 'high';
  return isInteractiveConversationImportReason(reason) ? 'high' : 'low';
}

function droppedImportRetryPriority({
  priority = 'low',
  firstRefusedAt = 0,
  now = Date.now(),
  runningTurn = false,
  focusedViewer = false,
  ageMs = 60_000,
} = {}) {
  const normalized = priority === 'low' ? 'low' : 'high';
  if (normalized !== 'low' || (!runningTurn && !focusedViewer)) return normalized;
  const first = Math.max(0, Number(firstRefusedAt) || 0);
  const current = Math.max(0, Number(now) || Date.now());
  return first > 0 && current - first >= Math.max(1, Number(ageMs) || 60_000) ? 'high' : 'low';
}

function targetedConversationImportRank(priority) {
  return priority === 'low' ? 1 : 0;
}

function transcriptDeltaPriority(options = {}) {
  if (process.env.CTM_DELTA_INTERACTIVE_PRIORITY === '0') return 'low';
  if (options.attached === true) return 'high';
  const now = Number(options.now) || Date.now();
  const lastActiveAt = Math.max(0, Number(options.lastActiveAt) || 0);
  const recentWindowMs = Math.max(0, Number(options.recentWindowMs) || 60_000);
  return lastActiveAt > 0 && now - lastActiveAt <= recentWindowMs ? 'high' : 'low';
}

module.exports = {
  isInteractiveConversationImportReason,
  targetedConversationImportPriority,
  targetedConversationImportRank,
  droppedImportRetryPriority,
  transcriptDeltaPriority,
};
