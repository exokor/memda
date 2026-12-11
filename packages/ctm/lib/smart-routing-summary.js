'use strict';

const ROUTING_CONTROL_RE = /^(?:\/|\$)?(?:query|route)(?:\s|$)/i;
const ACK_ONLY_RE = /^(?:ok|okay|yes|yeah|yep|no|nope|thanks|thank you|continue|go ahead|do it|please do|sounds good|sgtm|retry|try again)[.!?\s]*$/i;

function compactText(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/\u0000/g, '')
    .trim();
}

function truncateText(value, max = 200) {
  const text = compactText(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}...`;
}

function parseMeta(row = {}) {
  const raw = row.metadata || row.meta || row.meta_json || '';
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function messageText(row = {}) {
  return compactText(row.text != null ? row.text : (row.content != null ? row.content : row.message));
}

function isRoutingControlPrompt(text) {
  const value = compactText(text);
  if (!value) return true;
  if (ROUTING_CONTROL_RE.test(value)) return true;
  if (ACK_ONLY_RE.test(value)) return true;
  if (/^[1-9][0-9]?$/.test(value)) return true;
  return false;
}

function isNativeCompactMessage(row = {}) {
  const meta = parseMeta(row);
  const sourceKind = String(meta.sourceKind || meta.source_kind || meta.kind || '').toLowerCase();
  if (sourceKind.includes('compact') || sourceKind.includes('summary')) return true;
  if (meta.compacted === true || meta.compact === true || meta.summary === true) return true;
  const text = messageText(row);
  return /^summary\s*:/i.test(text) || /^compacted conversation summary\s*:/i.test(text);
}

function roleOf(row = {}) {
  return String(row.role || row.author || '').trim().toLowerCase();
}

function latestMessageBy(messages, predicate) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (predicate(msg)) return msg;
  }
  return null;
}

function deriveSmartRoutingSummaryFromMessages(messages = [], session = {}) {
  const rows = Array.isArray(messages) ? messages.filter(Boolean) : [];
  const nativeCompact = latestMessageBy(rows, row => isNativeCompactMessage(row) && messageText(row));
  const latestPrompt = latestMessageBy(rows, (row) => {
    if (roleOf(row) !== 'user') return false;
    const text = messageText(row);
    return text && !isRoutingControlPrompt(text);
  });
  const latestAssistant = latestMessageBy(rows, (row) => {
    const role = roleOf(row);
    if (role !== 'assistant' && role !== 'final' && role !== 'model') return false;
    const text = messageText(row);
    return text && !/^thinking\b/i.test(text);
  });

  const promptText = latestPrompt ? messageText(latestPrompt) : '';
  const outcomeText = latestAssistant ? messageText(latestAssistant) : '';
  const compactSummary = nativeCompact ? messageText(nativeCompact).replace(/^summary\s*:\s*/i, '') : '';
  let summary = '';
  let source = '';
  if (compactSummary) {
    summary = truncateText(compactSummary, 200);
    source = 'native-compact';
  } else if (promptText && outcomeText) {
    summary = truncateText(`Working on: ${promptText}. Last result: ${outcomeText}`, 200);
    source = 'derived';
  } else if (promptText) {
    summary = truncateText(`Working on: ${promptText}`, 200);
    source = 'derived';
  } else if (outcomeText) {
    summary = truncateText(`Last result: ${outcomeText}`, 200);
    source = 'derived';
  } else {
    summary = '';
    source = '';
  }

  const routingText = [
    session.title || session.label || '',
    session.cwd || session.projectPath || session.project_path || '',
    session.branch || session.gitBranch || session.git_branch || '',
    summary,
    promptText,
    outcomeText,
  ].map(value => truncateText(value, 500)).filter(Boolean).join('\n');

  return {
    summary,
    latestPrompt: truncateText(promptText, 500),
    latestOutcome: truncateText(outcomeText, 500),
    routingText,
    source,
  };
}

module.exports = {
  compactText,
  truncateText,
  isRoutingControlPrompt,
  deriveSmartRoutingSummaryFromMessages,
};
