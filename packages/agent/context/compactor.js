'use strict';

const { estimateTokens, estimateMessagesTokens, recordTokenEstimateFeedback } = require('./token-counter');
const { normalizeCompactionReason } = require('../coding/compaction-transaction');
const { assertToolPairing, assertWireMessages, toWireMessages } = require('../llm/message-guard');
const { resolveCompactionWindow, FLOOR_CONTEXT_WINDOW } = require('../lib/model-facts');

const COMPACTION_THRESHOLD = 0.75;     // Compact at 75% of context window
const KEEP_RECENT_MESSAGES = 4;        // Always keep last 4 messages verbatim

/**
 * Check whether the conversation should be compacted.
 * @param {Array} messages
 * @param {number} systemPromptTokens - estimated tokens in the system prompt
 * @param {number} contextWindow
 * @returns {boolean}
 */
function shouldCompact(messages, systemPromptTokens, contextWindow = FLOOR_CONTEXT_WINDOW, usage = null, opts = {}) {
  const estimated = (systemPromptTokens || 0) + estimateMessagesTokens(messages, opts);
  const actualInput = Number.isFinite(usage?.input) ? usage.input
    : Number.isFinite(usage?.inputTokens) ? usage.inputTokens
      : Number.isFinite(usage?.input_tokens) ? usage.input_tokens
        : null;
  if (actualInput != null) {
    recordTokenEstimateFeedback({
      provider: opts.provider || usage?.provider || '',
      model: opts.model || usage?.model || '',
      estimated,
      actual: actualInput,
    });
  }
  const totalTokens = actualInput == null ? estimated : Math.max(estimated, actualInput);
  return totalTokens > COMPACTION_THRESHOLD * contextWindow;
}

/**
 * Immediately truncate a tool result based on tool type.
 * Called right after each tool execution to keep results lean.
 * @param {string} toolName
 * @param {string} resultStr - JSON string of the tool result
 * @returns {string} - truncated JSON string
 */
function compactToolResult(toolName, resultStr) {
  if (!resultStr) return resultStr;

  // Try registered plugin hooks first.
  // Plugins can register per-tool compaction logic via
  // registerCompactionHook(); we consult them BEFORE the built-in
  // heuristics. Hook returning null = defer to built-in below.
  try {
    const { tryCompact } = require('./compaction-hooks');
    const hookResult = tryCompact(toolName, resultStr);
    if (hookResult && typeof hookResult.compacted === 'string') {
      return hookResult.compacted;
    }
  } catch {}

  // think tool: keep full — cheap and important for reasoning
  if (toolName === 'think') return resultStr;

  // search_memories: parse and keep top 5 results
  if (toolName === 'search_memories') {
    try {
      const parsed = JSON.parse(resultStr);
      if (parsed.memories && Array.isArray(parsed.memories)) {
        parsed.memories = parsed.memories.slice(0, 5);
        parsed.count = parsed.memories.length;
        parsed._compacted = true;
        return JSON.stringify(parsed);
      }
    } catch {
      // If parse fails, fall through to default truncation
    }
  }

  // Slack / MCP calls: truncate to 2000 chars
  if (toolName === 'mcp_call' || toolName.startsWith('slack_')) {
    if (resultStr.length > 2000) {
      return smartTruncate(resultStr, { maxChars: 2000, direction: 'head+tail', toolName });
    }
    return resultStr;
  }

  // calendar_events: keep all events but strip verbose fields (notes, location, full attendee list)
  if (toolName === 'calendar_events') {
    try {
      const parsed = JSON.parse(resultStr);
      if (parsed.events && Array.isArray(parsed.events)) {
        parsed.events = parsed.events.map(e => ({
          title: e.title,
          start: e.start,
          end: e.end,
          calendar: e.calendar,
          allDay: e.allDay || undefined,
          attendees: e.attendees && e.attendees.length > 3
            ? e.attendees.slice(0, 3).concat(`+${e.attendees.length - 3} more`)
            : e.attendees,
        }));
        parsed._compacted = true;
        return JSON.stringify(parsed);
      }
    } catch {}
  }

  // Default: truncate to 3000 chars
  if (resultStr.length > 3000) {
    return smartTruncate(resultStr, { maxChars: 3000, direction: 'head+tail', toolName });
  }
  return resultStr;
}

function smartTruncate(text, { maxChars, direction = 'head+tail', toolName = 'tool' } = {}) {
  try {
    const { truncateOutput } = require('../tools/smart-truncation');
    const result = truncateOutput(String(text || ''), 'chat', toolName || 'tool', { maxChars, direction });
    if (result?.content && result.content.length <= maxChars + 500) return result.content;
  } catch {}
  const value = String(text || '');
  if (value.length <= maxChars) return value;
  const head = Math.max(0, Math.floor(maxChars * 0.6));
  const tail = Math.max(0, maxChars - head - 80);
  return `${value.slice(0, head)}\n... [truncated ${value.length - head - tail} chars] ...\n${value.slice(-tail)}`;
}

// The one resolver. tokens is always > 0 (explicit > model-facts >
// FLOOR_CONTEXT_WINDOW, unverified). resolveContextWindow keeps returning a
// bare number for existing callers; resolveContextWindowWithSource exposes
// the source too, for callers that persist/log it (chat/phases/prepare-run.js).
function resolveContextWindowWithSource(provider, opts = {}) {
  return resolveCompactionWindow({
    modelId: opts.model || provider?.model,
    providerId: provider?.type || opts.provider,
    contextWindow: opts.contextWindow ?? opts.context_window,
    brain: opts.brain,
  });
}

function resolveContextWindow(provider, opts = {}) {
  return resolveContextWindowWithSource(provider, opts).tokens;
}

/**
 * Prepare a compacted candidate without mutating or persisting canonical history.
 * The owning chat/session layer remains responsible for committing the returned
 * candidate. Mechanical/degraded summaries are explicitly labelled in the result.
 *
 * @param {Array} messages - conversation messages
 * @param {object} provider - Unified LLM provider (must have provider.chat())
 * @param {object} opts - { contextWindow, model }
 * @returns {Promise<{ messages: Array, summary: string, tokensBeforeCompaction: number, tokensAfterCompaction: number }>}
 */
async function compactMessages(messages, provider, opts = {}) {
  const tokensBeforeCompaction = estimateMessagesTokens(messages);
  const reason = normalizeCompactionReason(opts.reason || 'token_pressure');

  if (messages.length <= KEEP_RECENT_MESSAGES) {
    return {
      messages,
      summary: null,
      tokensBeforeCompaction,
      tokensAfterCompaction: tokensBeforeCompaction,
    };
  }

  // Split only at a complete tool-use/tool-result boundary. A raw fixed-count
  // cut can leave the call in the summarized prefix and its result in the
  // verbatim suffix, creating an invalid provider request.
  const { CompactionService, widenCutToPairBoundary } = require('../coding/compaction-service');
  const requestedCut = messages.length - KEEP_RECENT_MESSAGES;
  const pairSafeCut = widenCutToPairBoundary(messages, requestedCut);
  if (pairSafeCut <= 0) {
    return {
      compacted: false,
      status: 'failed',
      code: 'COMPACTION_NOT_NEEDED',
      reason: 'no_pair_safe_head',
      historyUnchanged: true,
      messages: structuredClone(messages),
      summary: null,
      tokensBeforeCompaction,
      tokensAfterCompaction: tokensBeforeCompaction,
    };
  }
  const olderMessages = messages.slice(0, pairSafeCut);
  const recentMessages = messages.slice(pairSafeCut);

  const service = new CompactionService({
    provider,
    model: opts.model || provider?.model || require('../llm/model-roles').resolveRoleModel(require('../brain'), { role: 'chat' }).model,
    contextWindow: resolveContextWindow(provider, opts),
    threshold: opts.threshold || COMPACTION_THRESHOLD,
    tailTokenBudget: opts.tailTokenBudget || 1,
    keepRecentUserTurns: opts.keepRecentUserTurns || 0,
  });
  const compacted = await service.prepare(olderMessages, {
    sessionId: opts.sessionId || '',
    cwd: opts.cwd || '',
    reason,
    tailMode: 'continue',
    continuePrompt: 'Continue the chat from this compact summary.',
    grounding: opts.grounding || '',
    state: opts.state || messages,
    enforceShrinkGuard: false,
  });
  if (!compacted?.compacted) return { ...compacted, status: 'failed', historyUnchanged: true };

  const summary = compacted.summary || '';
  const candidate = [
    { role: 'user', content: `[Conversation history summary]\n${summary}` },
    { role: 'assistant', content: 'Understood. I have the conversation context. Continuing from where we left off.' },
    ...recentMessages,
  ];
  const tokensAfterCompaction = estimateMessagesTokens(candidate);
  try {
    const context = {
      provider: opts.provider || provider?.type || provider?.provider || '',
      model: opts.model || provider?.model || '',
    };
    assertToolPairing(candidate, { ...context, strict: true });
    const wire = toWireMessages(candidate, context);
    assertWireMessages(wire, context);
    assertToolPairing(wire, { ...context, strict: true });
  } catch (error) {
    return {
      compacted: false,
      status: 'failed',
      code: 'COMPACTION_CANDIDATE_INVALID',
      message: error?.message || String(error),
      reason,
      historyUnchanged: true,
      messages: structuredClone(messages),
      summary: null,
      tokensBeforeCompaction,
      tokensAfterCompaction: tokensBeforeCompaction,
    };
  }
  console.log(`[compactor] Prepared ${tokensBeforeCompaction} tokens -> ${tokensAfterCompaction} tokens`);
  return {
    ...compacted,
    compacted: true,
    status: 'prepared',
    preparationOnly: true,
    messages: candidate,
    summary,
    summaryMode: compacted.summaryDegraded ? 'mechanical_degraded' : 'model',
    tokensBeforeCompaction,
    tokensAfterCompaction,
  };
}

module.exports = {
  COMPACTION_THRESHOLD,
  KEEP_RECENT_MESSAGES,
  shouldCompact,
  compactToolResult,
  compactMessages,
  resolveContextWindow,
  resolveContextWindowWithSource,
};
