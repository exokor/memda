'use strict';

/**
 * Smart context compaction for the coding agent.
 * Replaces blunt character truncation with semantic compaction.
 * Prioritizes: errors > test results > file reads > tool outputs > successes.
 */

const PRIORITY = {
  ERROR: 10,
  TEST_RESULT: 9,
  DIAGNOSTIC: 8,
  FILE_READ: 5,
  TOOL_OUTPUT: 4,
  PLAN: 6,
  SUCCESS_MSG: 2,
  ASSISTANT_TEXT: 3,
  DEFAULT: 3,
};

/**
 * Classify a message by its content to determine compaction priority.
 * @param {object} msg - { role, content, toolCall?, toolResult? }
 * @returns {number} Priority score (higher = keep longer)
 */
function classifyMessage(msg) {
  const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
  const toolName = msg.toolCall?.name || msg.tool_use?.name || '';

  // Errors are highest priority — always keep
  if (/error|Error|ERROR|FAIL|failed|exception|TypeError|SyntaxError|ReferenceError/i.test(content)) {
    return PRIORITY.ERROR;
  }

  // Test results
  if (/test|PASS|FAIL|✓|✗|assertion|expect/i.test(content) && /run_shell/.test(toolName)) {
    return PRIORITY.TEST_RESULT;
  }

  // LSP diagnostics
  if (/diagnostic|lsp_diagnostics|warning.*line/i.test(content) || toolName === 'lsp_diagnostics') {
    return PRIORITY.DIAGNOSTIC;
  }

  // Planning
  if (toolName === 'update_todos' || /plan|step\s+\d|todo/i.test(content)) {
    return PRIORITY.PLAN;
  }

  // File reads
  if (/read_file|glob|grep_files|list_directory/.test(toolName)) {
    return PRIORITY.FILE_READ;
  }

  // General tool output
  if (toolName) {
    return PRIORITY.TOOL_OUTPUT;
  }

  // Success messages (low priority — can be summarized)
  if (/success|done|complete|finished|created|updated/i.test(content) && content.length < 200) {
    return PRIORITY.SUCCESS_MSG;
  }

  // Assistant text
  if (msg.role === 'assistant') {
    return PRIORITY.ASSISTANT_TEXT;
  }

  return PRIORITY.DEFAULT;
}

/**
 * Compact a message array to fit within a character budget.
 * Preserves high-priority messages, summarizes low-priority ones.
 *
 * @param {Array} messages - Array of { role, content, ... } messages
 * @param {number} budgetChars - Maximum total characters
 * @param {object} [options]
 * @param {number} [options.keepFirst] - Always keep first N messages (default: 2)
 * @param {number} [options.keepLast] - Always keep last N messages (default: 3)
 * @returns {Array} Compacted messages
 */
function compactMessages(messages, budgetChars, options = {}) {
  const { keepFirst = 2, keepLast = 3 } = options;

  if (!messages || messages.length === 0) return [];

  // Compute total size
  const totalSize = messages.reduce((sum, m) => sum + messageSize(m), 0);
  if (totalSize <= budgetChars) return messages; // no compaction needed

  // Score and tag each message
  const scored = messages.map((msg, idx) => ({
    msg,
    idx,
    priority: classifyMessage(msg),
    size: messageSize(msg),
    protected: idx < keepFirst || idx >= messages.length - keepLast,
  }));

  // Protected messages are always kept
  const protectedMsgs = scored.filter(s => s.protected);
  const evictable = scored.filter(s => !s.protected);

  // Sort evictable by priority ascending (lowest priority evicted first)
  evictable.sort((a, b) => a.priority - b.priority);

  let usedBudget = protectedMsgs.reduce((sum, s) => sum + s.size, 0);
  const kept = new Set(protectedMsgs.map(s => s.idx));

  // Add evictable messages in priority order until budget is exceeded
  for (const item of evictable.reverse()) {
    if (usedBudget + item.size <= budgetChars) {
      kept.add(item.idx);
      usedBudget += item.size;
    } else {
      // Try to include a truncated version for high-priority messages
      if (item.priority >= PRIORITY.PLAN) {
        const truncated = truncateMessage(item.msg, Math.max(200, budgetChars - usedBudget));
        if (truncated) {
          item.msg = truncated;
          kept.add(item.idx);
          usedBudget += messageSize(truncated);
        }
      }
    }
  }

  // Rebuild in original order, inserting compaction markers where messages were dropped
  const result = [];
  let droppedCount = 0;
  const scoredByIdx = new Map(scored.map(s => [s.idx, s]));

  for (let i = 0; i < messages.length; i++) {
    if (kept.has(i)) {
      if (droppedCount > 0) {
        result.push({
          role: 'system',
          content: `[${droppedCount} message${droppedCount > 1 ? 's' : ''} compacted]`,
        });
        droppedCount = 0;
      }
      const item = scoredByIdx.get(i);
      result.push(item ? item.msg : messages[i]);
    } else {
      droppedCount++;
    }
  }

  if (droppedCount > 0) {
    result.push({
      role: 'system',
      content: `[${droppedCount} message${droppedCount > 1 ? 's' : ''} compacted]`,
    });
  }

  return result;
}

/**
 * Compact a cumulative context string with semantic awareness.
 * @param {string} context - Raw cumulative context
 * @param {number} budgetChars - Max characters
 * @returns {string} Compacted context
 */
function compactContext(context, budgetChars) {
  if (!context || context.length <= budgetChars) return context;

  // Split into sections by step markers
  const sections = context.split(/(?=\n\[Step \d+)/);
  if (sections.length <= 1) {
    return context.slice(-budgetChars);
  }

  // Score sections
  const scored = sections.map((section, idx) => ({
    section,
    idx,
    priority: /error|fail|Error/i.test(section) ? PRIORITY.ERROR :
              /test|PASS|FAIL/i.test(section) ? PRIORITY.TEST_RESULT :
              PRIORITY.SUCCESS_MSG,
    size: section.length,
  }));

  // Always keep last 2 sections and any error sections
  let usedBudget = 0;
  const kept = [];

  // Keep last 2 sections always
  const lastTwo = scored.slice(-2);
  for (const s of lastTwo) {
    kept.push(s);
    usedBudget += s.size;
  }

  // Add error sections
  for (const s of scored.slice(0, -2)) {
    if (s.priority >= PRIORITY.ERROR && usedBudget + s.size <= budgetChars) {
      kept.push(s);
      usedBudget += s.size;
    }
  }

  // Fill remaining budget with other sections (newest first)
  for (const s of scored.slice(0, -2).reverse()) {
    if (kept.includes(s)) continue;
    if (usedBudget + s.size <= budgetChars) {
      kept.push(s);
      usedBudget += s.size;
    }
  }

  // Sort by original index
  kept.sort((a, b) => a.idx - b.idx);

  const compactedCount = scored.length - kept.length;
  let result = kept.map(s => s.section).join('');

  if (compactedCount > 0) {
    result = `[${compactedCount} earlier step${compactedCount > 1 ? 's' : ''} compacted]\n` + result;
  }

  // Final safety: if still over budget, fall back to tail truncation
  if (result.length > budgetChars) {
    result = result.slice(-budgetChars);
  }

  return result;
}

function messageSize(msg) {
  const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
  return content.length;
}

function truncateMessage(msg, maxChars) {
  const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
  if (content.length <= maxChars) return msg;
  return {
    ...msg,
    content: content.slice(0, maxChars - 20) + '\n[...truncated]',
  };
}

module.exports = {
  PRIORITY,
  classifyMessage,
  compactMessages,
  compactContext,
};
