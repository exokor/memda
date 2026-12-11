'use strict';

const {
  estimateTokens,
  estimateMessagesTokens,
  recordTokenEstimateFeedback,
} = require('../context/token-counter');
const { newId, textFromContent } = require('./model-message');
const { loadPromptText } = require('./prompt-bundle');
const { formatSessionPlanForPrompt } = require('./session-plan');
const { assertToolPairing, assertWireMessages, toWireMessages } = require('../llm/message-guard');
const { repairToolPairing } = require('../conversation/turn-context');
const { normalizeCompactionReason } = require('./compaction-transaction');

const DEFAULT_THRESHOLD = 0.75;
const DEFAULT_TAIL_TOKEN_BUDGET = 8000;
const DEFAULT_KEEP_RECENT_USER_TURNS = 4;
const MIN_COMPACTION_SHRINK_FRACTION = 0.15;
// Near-full occupancy (Codex-informed) switches the replacement shape
// to the aggressive minimal form (recent user turns + summary, tool outputs
// dropped) so a >=15% shrink is structurally guaranteed instead of hoped for.
const DEFAULT_NEAR_FULL_FRACTION = 0.9;
const DEFAULT_NEAR_FULL_USER_TOKEN_BUDGET = 4000;
// The shrink-guard ladder's terminal rung (fresh-window rollover) is
// bounded to at most this many rollovers per compact() call — the ladder is
// a straight-line escalation (never recurses into itself), so this is a
// defense-in-depth counter against any future recursive use, not a normal
// operating limit.
const MAX_LADDER_ROLLOVERS_PER_CALL = 1;
const COMPACTION_CONTINUATION_NUDGE = 'Context was compacted. Continue the current task from the state above; do not ask the user to re-confirm.';
// The compaction replacement's assistant summary message is a
// summarizer's RESTATEMENT of prior narration, not fresh evidence — tag it so
// the model (and a human reading the transcript) does not treat a compacted
// claim as freshly re-verified. REPLACES the old unprefixed `Compaction
// summary:\n` line (never stacked — see SUMMARY_PROVENANCE_PREFIX_LEGACY
// below for the backward-compat matcher over already-persisted transcripts).
const SUMMARY_PROVENANCE_PREFIX = 'Compaction summary (derived from prior narration, not fresh evidence — re-verify via breadcrumbs before relying on claims):\n';
// The old, earlier shape. Persisted transcripts (compaction parts written
// before this change, and durable /compact reset bases) still carry this
// exact prefix — anything that needs to recognize "this message is a
// compaction summary" by its text prefix must match BOTH.
const SUMMARY_PROVENANCE_PREFIX_LEGACY = 'Compaction summary:\n';
const SUMMARY_PROVENANCE_PREFIX_RE = /^Compaction summary(?: \(derived from prior narration[^)]*\))?:\n/;

function memdaContextProvenanceEnabled() {
  return process.env.MEMDA_CONTEXT_PROVENANCE !== '0';
}

function compactionSummaryHeader() {
  return memdaContextProvenanceEnabled() ? SUMMARY_PROVENANCE_PREFIX : SUMMARY_PROVENANCE_PREFIX_LEGACY;
}

// Recognizes an assistant message's content as a compaction-summary
// replacement in EITHER the earlier (`Compaction summary:\n`) or
// later (provenance-prefixed) shape.
function isCompactionSummaryText(text) {
  return typeof text === 'string' && SUMMARY_PROVENANCE_PREFIX_RE.test(text);
}
const REPLACEABLE_COMPACTION_SYNTHETICS = new Set([
  'post-compaction-grounding',
  'overflow-replay',
  'compaction-continuation',
]);
const NON_HUMAN_SYNTHETIC_MESSAGES = new Set([
  ...REPLACEABLE_COMPACTION_SYNTHETICS,
  'interrupted-turn-history-marker',
]);

let compactionShrinkAborts = 0;

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function configuredTailTokenBudget(explicit) {
  if (explicit != null) return positiveInteger(explicit, DEFAULT_TAIL_TOKEN_BUDGET);
  return positiveInteger(process.env.MEMDA_COMPACT_TAIL_TOKENS, DEFAULT_TAIL_TOKEN_BUDGET);
}

function getCompactionStats() {
  return { memda_compaction_shrink_aborts: compactionShrinkAborts };
}

function recordCompactionShrinkAbort({ reason = '', tokensBefore = 0, tokensAfter = 0 } = {}) {
  compactionShrinkAborts += 1;
  try {
    require('../telemetry').track('memda_compaction_shrink_aborts', {
      reason,
      tokens_before: tokensBefore,
      tokens_after: tokensAfter,
    });
  } catch {
    /* expected: require('../telemetry')/track() throws when the telemetry module is absent
       or its sink is down; the abort is already counted in compactionShrinkAborts (read via
       getCompactionStats), so the caller loses nothing but the remote metric. */
  }
}

// Kill switch: default ON. Set to '0' to restore the pre-ladder
// dead-end behavior (return MEMDA_COMPACTION_INSUFFICIENT_SHRINK unchanged)
// for rollback safety.
function isCompactionLadderEnabled() {
  return String(process.env.MEMDA_CODING_COMPACT_LADDER ?? '').trim() !== '0';
}

// Pruning: the cheap compaction layer. Triggers earlier than summarization and only
// shrinks OLD tool outputs — no LLM call, no decisions lost. Codex-aligned eviction:
// re-derivable outputs (file reads, command/search output) are EVICTED to a tiny re-read
// pointer rather than summarized — the file is still on disk, so the agent re-reads on
// demand instead of carrying (or lossily summarizing) stale bytes. Other large outputs
// keep the head-truncation fallback.
const DEFAULT_PRUNE_THRESHOLD = 0.60;
const DEFAULT_PRUNE_PROTECT_TOKENS = 40000;
const DEFAULT_PRUNE_MAX_TOOL_OUTPUT_CHARS = 2000;
const DEFAULT_PRUNE_PROTECTED_TOOLS = Object.freeze(['skill', 'update_todos', 'task', 'ask_user']);
// Tools whose output is RE-DERIVABLE on demand (the file/command is still there), so an
// old result can be fully evicted to a re-read pointer instead of truncated/summarized.
const RE_DERIVABLE_TOOLS = Object.freeze(new Set([
  'read_file', 'run_shell', 'grep_files', 'glob', 'list_directory',
  'pdf_info', 'pdf_read_pages', 'pdf_render_pages',
]));
// Record-time tool-output capping (artifact-store.js) stamps a
// "[... N chars offloaded ...]" marker on content it already shrank. This
// regex must recognize that marker too so a later prune() pass treats
// already-offloaded content as idempotent instead of truncating it again.
const PRUNED_MARKER_RE = /\[(?:pruned|evicted) \d+ chars|\[[^[\]]*\d+ chars offloaded/;

// Build the "[evicted N chars … — re-read/re-run X if you need it]" pointer that names
// exactly how to get the detail back, from the originating tool's input.
function evictionPointer(name, input = {}, evictedChars = 0) {
  const q = (v) => '`' + String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 200) + '`';
  let action;
  switch (name) {
    case 'read_file': action = input.file_path ? `re-read ${q(input.file_path)}` : 're-read the file'; break;
    case 'run_shell': action = input.command ? `re-run ${q(input.command)}` : 're-run the command'; break;
    case 'grep_files': action = (input.query || input.pattern) ? `re-run the search for ${q(input.query || input.pattern)}` : 're-run the search'; break;
    case 'glob': action = input.pattern ? `re-run the glob ${q(input.pattern)}` : 're-run the glob'; break;
    case 'list_directory': action = input.directory ? `re-list ${q(input.directory)}` : 're-list the directory'; break;
    default: action = 're-run the tool';
  }
  return `[evicted ${evictedChars} chars of old ${name || 'tool'} output to save context — ${action} if you need it]`;
}

function toolPairSpans(messages = []) {
  const spans = new Map();
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const content = Array.isArray(messages[messageIndex]?.content) ? messages[messageIndex].content : [];
    for (const block of content) {
      const id = block?.type === 'tool_use' && block.id
        ? String(block.id)
        : block?.type === 'tool_result' && block.tool_use_id
          ? String(block.tool_use_id)
          : '';
      if (!id) continue;
      const span = spans.get(id) || { first: messageIndex, last: messageIndex, hasUse: false, hasResult: false };
      span.first = Math.min(span.first, messageIndex);
      span.last = Math.max(span.last, messageIndex);
      if (block.type === 'tool_use') span.hasUse = true;
      if (block.type === 'tool_result') span.hasResult = true;
      spans.set(id, span);
    }
  }
  return [...spans.values()].filter((span) => span.hasUse && span.hasResult);
}

function widenCutToPairBoundary(messages = [], requestedStart = 0) {
  let start = Math.max(0, Math.min(messages.length, Number(requestedStart) || 0));
  const spans = toolPairSpans(messages);
  let changed = true;
  while (changed && start > 0) {
    changed = false;
    for (const span of spans) {
      if (span.first < start && span.last >= start) {
        start = span.first;
        changed = true;
      }
    }
  }
  return start;
}

// Chunked summarization: a single LLM call used to see at most the first
// 60k chars of the head — everything past that silently vanished from the
// summary. Chunk and chain instead; if the head is still too big, keep the
// oldest chunks (original task framing) plus the newest and note the gap.
const SUMMARY_CHUNK_CHARS = 60000;
const SUMMARY_MAX_CHUNKS = 4;

// Feedback pinning: the user's OWN turns are the highest-signal content and the thing
// summaries reliably blur — a specific correction becomes "user requested improvements",
// so the agent re-makes
// the same mistakes after a compaction. Keep the recent human instructions VERBATIM
// alongside the summary. Bounded by a token budget (recent-first) so it can't itself
// blow the window.
const DEFAULT_PIN_USER_TURN_TOKENS = 12000;

class CompactionService {
  constructor({
    provider,
    model,
    contextWindow,
    contextWindowSource,
    threshold = DEFAULT_THRESHOLD,
    tailTokenBudget,
    keepRecentUserTurns = DEFAULT_KEEP_RECENT_USER_TURNS,
    pruneThreshold = DEFAULT_PRUNE_THRESHOLD,
    pruneProtectTokens = DEFAULT_PRUNE_PROTECT_TOKENS,
    pruneMaxToolOutputChars = DEFAULT_PRUNE_MAX_TOOL_OUTPUT_CHARS,
    pruneProtectedTools = DEFAULT_PRUNE_PROTECTED_TOOLS,
    nearFullFraction = DEFAULT_NEAR_FULL_FRACTION,
    nearFullUserTokenBudget = DEFAULT_NEAR_FULL_USER_TOKEN_BUDGET,
    now,
  } = {}) {
    // No silent 200000 default — every caller must resolve a real
    // window (route override / model-facts / the resolver's own floor)
    // BEFORE constructing this service. A caller that got this wrong (e.g.
    // an unresolved 0/undefined leaking through) fails loudly here instead
    // of quietly compacting against the wrong budget.
    if (!(Number(contextWindow) > 0)) {
      throw new TypeError(`CompactionService requires contextWindow > 0 (got ${contextWindow})`);
    }
    this.provider = provider || null;
    this.model = model || provider?.model || '';
    this.contextWindow = contextWindow;
    this.contextWindowSource = contextWindowSource || null;
    this.threshold = threshold;
    this.tailTokenBudget = configuredTailTokenBudget(tailTokenBudget);
    this.keepRecentUserTurns = keepRecentUserTurns;
    this.pruneThreshold = pruneThreshold;
    this.pruneProtectTokens = pruneProtectTokens;
    this.pruneMaxToolOutputChars = pruneMaxToolOutputChars;
    this.pruneProtectedTools = new Set(pruneProtectedTools || []);
    this.nearFullFraction = nearFullFraction;
    this.nearFullUserTokenBudget = nearFullUserTokenBudget;
    this.now = now || (() => new Date().toISOString());
  }

  _tokenEstimateOptions() {
    return {
      provider: this.provider?.type || this.provider?.provider || this.provider?.providerType || '',
      model: this.model || this.provider?.model || '',
    };
  }

  _estimateMessages(messages) {
    return estimateMessagesTokens(messages, this._tokenEstimateOptions());
  }

  _actualInputTokens(usage) {
    if (Number.isFinite(usage?.input)) return usage.input;
    if (Number.isFinite(usage?.inputTokens)) return usage.inputTokens;
    if (Number.isFinite(usage?.input_tokens)) return usage.input_tokens;
    return null;
  }

  observeUsage({ messages = [], systemTokens = 0, usage = null } = {}) {
    const actual = this._actualInputTokens(usage);
    if (actual == null) return null;
    return recordTokenEstimateFeedback({
      ...this._tokenEstimateOptions(),
      estimated: systemTokens + this._estimateMessages(messages),
      actual,
    });
  }

  _measuredTokens({ messages = [], systemTokens = 0, usage = null } = {}) {
    const actualInput = this._actualInputTokens(usage);
    const estimated = systemTokens + this._estimateMessages(messages);
    // Use the LARGER of the provider's real last-turn occupancy and our text
    // estimate. The estimator may still undercount code/diff/JSON-heavy history,
    // so on its own it can let the live
    // window silently run past 100% (e.g. real 234k while the estimate read
    // <150k). The real occupancy is authoritative but can be slightly stale (it
    // predates messages appended since that turn). max() defeats both blind
    // spots: compaction fires when EITHER signal crosses the threshold.
    if (actualInput == null) return estimated;
    return Math.max(actualInput, estimated);
  }

  shouldCompact({ messages = [], systemTokens = 0, usage = null, contextWindow = this.contextWindow } = {}) {
    return this._measuredTokens({ messages, systemTokens, usage }) >= contextWindow * this.threshold;
  }

  shouldPrune({ messages = [], systemTokens = 0, usage = null, contextWindow = this.contextWindow } = {}) {
    return this._measuredTokens({ messages, systemTokens, usage }) >= contextWindow * this.pruneThreshold;
  }

  /**
   * Cheap compaction layer: truncate tool outputs in OLD turns, keeping the
   * recent `protectTokens` of conversation untouched. Pure — returns new
   * message objects for anything modified; idempotent (already-pruned blocks
   * carry a marker and are skipped). No LLM call.
   */
  prune(messages = [], {
    protectTokens = this.pruneProtectTokens,
    maxToolOutputChars = this.pruneMaxToolOutputChars,
    protectedTools = this.pruneProtectedTools,
  } = {}) {
    const tokensBefore = this._estimateMessages(messages);
    if (!Array.isArray(messages) || messages.length === 0) {
      return { pruned: false, messages: messages || [], prunedBlocks: 0, tokensBefore, tokensAfter: tokensBefore };
    }

    const protectedSet = protectedTools instanceof Set ? protectedTools : new Set(protectedTools || []);
    const toolInfoById = new Map();
    for (const msg of messages) {
      if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block?.type === 'tool_use' && block.id) toolInfoById.set(block.id, { name: block.name || '', input: block.input || {} });
      }
    }

    // Everything from protectStartIndex onward is untouchable: the most
    // recent messages whose cumulative size fits the protect budget. The
    // message that crosses the budget is old enough to prune.
    let protectStartIndex = messages.length;
    let protectedTokens = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      protectedTokens += this._estimateMessages([messages[i]]);
      if (protectedTokens > protectTokens) break;
      protectStartIndex = i;
    }
    protectStartIndex = widenCutToPairBoundary(messages, protectStartIndex);

    let prunedBlocks = 0;
    const out = messages.map((msg, index) => {
      if (index >= protectStartIndex) return msg;
      if (!msg || !Array.isArray(msg.content)) return msg;
      let changed = false;
      const content = msg.content.map((block) => {
        if (block?.type !== 'tool_result') return block;
        const info = toolInfoById.get(block.tool_use_id) || {};
        const toolName = info.name || '';
        if (protectedSet.has(toolName)) return block;
        const text = toolResultText(block.content);
        if (PRUNED_MARKER_RE.test(text)) return block; // already pruned/evicted — idempotent
        if (text.length <= maxToolOutputChars) return block;
        changed = true;
        prunedBlocks += 1;
        // Re-derivable: evict to a re-read pointer (the file/command is still there).
        if (RE_DERIVABLE_TOOLS.has(toolName)) {
          return { ...block, content: evictionPointer(toolName, info.input, text.length) };
        }
        // Otherwise keep the head (it may hold info that can't be re-derived).
        const kept = text.slice(0, maxToolOutputChars);
        return {
          ...block,
          content: `${kept}\n[pruned ${text.length - kept.length} chars of old ${toolName || 'tool'} output to save context — re-run the tool if the full output is needed]`,
        };
      });
      return changed ? { ...msg, content } : msg;
    });

    if (prunedBlocks === 0) {
      return { pruned: false, messages, prunedBlocks: 0, protectStartIndex, tokensBefore, tokensAfter: tokensBefore };
    }
    return {
      pruned: true,
      messages: out,
      prunedBlocks,
      protectStartIndex,
      tokensBefore,
      tokensAfter: this._estimateMessages(out),
    };
  }

  selectTail(messages = [], {
    tailTokenBudget = this.tailTokenBudget,
    keepRecentUserTurns = this.keepRecentUserTurns,
  } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
      return { head: [], tail: [], tailStartIndex: -1, tailStartId: null, tailTokens: 0, headTokens: 0 };
    }

    let tailStartIndex = messages.length;
    let tailTokens = 0;
    let userTurns = 0;

    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      const msgTokens = this._estimateMessages([msg]);
      tailStartIndex = i;
      tailTokens += msgTokens;
      if (msg?.role === 'user') userTurns++;
      if (userTurns >= keepRecentUserTurns && tailTokens >= tailTokenBudget) break;
    }

    // A tool exchange is one protocol unit even when several calls/results are
    // interleaved. A budget cut may only move left (widen protection), never
    // right and silently discard the result half of a retained call.
    tailStartIndex = widenCutToPairBoundary(messages, tailStartIndex);
    tailTokens = this._estimateMessages(messages.slice(tailStartIndex));

    if (tailStartIndex <= 0) {
      return {
        head: [],
        tail: cloneMessages(messages),
        tailStartIndex: 0,
        tailStartId: getMessageId(messages[0], 0),
        tailTokens,
        headTokens: 0,
      };
    }

    const head = messages.slice(0, tailStartIndex);
    const tail = messages.slice(tailStartIndex);
    return {
      head: cloneMessages(head),
      tail: cloneMessages(tail),
      tailStartIndex,
      tailStartId: getMessageId(messages[tailStartIndex], tailStartIndex),
      tailTokens,
      headTokens: this._estimateMessages(head),
    };
  }

  /**
   * The Codex-minimal replacement shape for near-full occupancy —
   * `[recent human user turns <= budget] + [summary]`. Unlike selectTail
   * (which keeps a verbatim tool-call-and-response tail), this drops ALL
   * tool output / assistant work from what survives uncompressed: only the
   * words the user actually typed ride through raw, everything else is
   * summarized. This makes a >=15% shrink structural rather than hopeful.
   */
  _minimalNearFullSelection(messages = [], { tokenBudget = this.nearFullUserTokenBudget } = {}) {
    const humanTurns = selectPinnedUserTurns(messages, {
      tokenBudget,
      estimateMessages: (items) => this._estimateMessages(items),
    });
    if (!humanTurns.length) {
      // No recoverable human turns (e.g. an all-tool-call session) — fall
      // back to the ordinary tail selection; the shrink guard/ladder remain
      // the safety net if this genuinely can't hit 15%.
      return this.selectTail(messages, { tailTokenBudget: tokenBudget, keepRecentUserTurns: 1 });
    }
    const lastPicked = humanTurns[humanTurns.length - 1];
    let tailStartIndex = messages.length - 1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const candidate = messages[i];
      if (candidate?.role === lastPicked.role && JSON.stringify(candidate?.content ?? null) === JSON.stringify(lastPicked.content ?? null)) {
        tailStartIndex = i;
        break;
      }
    }
    return {
      head: cloneMessages(messages),
      tail: humanTurns,
      tailStartIndex,
      tailStartId: getMessageId(messages[tailStartIndex], tailStartIndex),
      tailTokens: this._estimateMessages(humanTurns),
      headTokens: this._estimateMessages(messages),
    };
  }

  async prepare(messages = [], {
    sessionId = '',
    cwd = '',
    reason,
    tailTokenBudget,
    keepRecentUserTurns,
    tailMode = 'preserve',
    continuePrompt = '',
    grounding = '',
    planSnapshot = null,
    enforceShrinkGuard = null,
    state = null,
    preservePinnedUserTurns = true,
    operationId = '',
  } = {}) {
    reason = normalizeCompactionReason(reason);

    const originalMessages = cloneMessages(messages);
    const compactionSourceMessages = originalMessages.filter((message) => (
      !REPLACEABLE_COMPACTION_SYNTHETICS.has(message?._memdaSynthetic)
    ));
    const repairInput = JSON.stringify(compactionSourceMessages);
    const repairedMessages = repairToolPairing(compactionSourceMessages, { recordTelemetry: false });
    const preparationDiagnostics = [];
    if (JSON.stringify(repairedMessages) !== repairInput) {
      preparationDiagnostics.push({ type: 'tool_pair_repair' });
    }
    // Compaction operates on a repaired clone. The canonical transcript is not
    // mutated, and strict validation below remains the final pre-swap gate.
    assertToolPairing(repairedMessages, { strict: true });

    let selection = this.selectTail(repairedMessages, { tailTokenBudget, keepRecentUserTurns });
    const tokensBefore = this._estimateMessages(messages);
    // A short conversation can still contain one enormous assistant/tool turn. The
    // default recent-user count would otherwise classify the entire conversation as
    // tail and make compaction a no-op. Keep the current incoming user turn raw, move
    // the oversized prefix into the head, and let verbatim user-turn pinning preserve
    // any earlier root instruction from that prefix.
    if (tailMode !== 'continue' && selection.head.length === 0 && repairedMessages.length > 1) {
      selection = this.selectTail(repairedMessages, { tailTokenBudget, keepRecentUserTurns: 1 });
    }
    if (tailMode !== 'continue' && selection.head.length === 0) {
      const noCompaction = {
        compacted: false,
        reason: 'no_compactable_head',
        messages: originalMessages,
        tokensBeforeCompaction: tokensBefore,
        tokensAfterCompaction: tokensBefore,
        contextWindowSource: this.contextWindowSource,
      };
      return noCompaction;
    }

    const compactionId = String(operationId || newId('compaction'));
    const previousSummary = state?._lastCompactionSummary || '';
    const hasExplicitPlanSnapshot = Array.isArray(planSnapshot);
    const planGrounding = formatSessionPlanForPrompt(planSnapshot).trim();
    const canonicalGrounding = hasExplicitPlanSnapshot
      ? String(grounding || '').replace(/<session_plan>[\s\S]*?<\/session_plan>/gi, '').trim()
      : String(grounding || '').trim();
    const continuationGrounding = [String(continuePrompt || '').trim(), COMPACTION_CONTINUATION_NUDGE]
      .filter(Boolean)
      .join('\n\n');
    const optionalPostCompactionGrounding = canonicalGrounding;
    const hardOverflow = reason === 'context_overflow';
    const lastUserRequest = hardOverflow
      ? lastRealUserRequest(repairedMessages) || lastPriorOverflowReplay(originalMessages)
      : null;
    const compactedBudget = this.contextWindow * this.threshold;

    const runPass = async (mode, selected) => {
      const continueMode = mode === 'continue' || mode === 'full_summarize_continue';
      const strongerMode = mode === 'full_summarize' || mode === 'full_summarize_continue';
      const summaryMessages = continueMode ? cloneMessages(repairedMessages) : selected.head;
      if (!summaryMessages.length) return null;
      const summarySelection = { ...selected, head: summaryMessages };
      const summaryDiagnostics = { degraded: false, reason: null };
      const summary = await this._summarize(summaryMessages, summarySelection, {
        previousSummary,
        stronger: strongerMode,
        diagnostics: summaryDiagnostics,
      });
      const userMessage = {
        role: 'user',
        content: `[Compaction:${compactionId}] Earlier Memda context was compacted. Recent tail starts at ${selected.tailStartId}.`,
      };
      const assistantMessage = { role: 'assistant', content: `${compactionSummaryHeader()}${summary}` };
      const continuationMessage = {
        role: 'user',
        content: continuationGrounding,
        _memdaSynthetic: 'compaction-continuation',
      };
      let pinnedUserTurns = preservePinnedUserTurns === false
        ? []
        : continueMode
        ? strongerMode
          ? []
          : selectPinnedUserTurns(repairedMessages, { estimateMessages: (items) => this._estimateMessages(items) })
        : strongerMode
          ? []
          : selectPinnedUserTurns(selected.head, { estimateMessages: (items) => this._estimateMessages(items) });
      const buildCompactedMessages = () => {
        const prefix = continueMode
          ? [userMessage, assistantMessage, ...pinnedUserTurns, continuationMessage]
          : [userMessage, assistantMessage, ...pinnedUserTurns];
        let next = prefix;
        const passGrounding = [
          process.env.MEMDA_CODING_COMPACT_V2 !== '0' ? optionalPostCompactionGrounding : '',
          planGrounding,
          continueMode ? '' : continuationGrounding,
        ].filter(Boolean).join('\n\n');
        if (passGrounding) {
          next = applyPostCompactionGrounding(next, passGrounding);
        }
        // Grounding belongs to the synthetic prefix. The selected tail is then
        // appended as one contiguous, byte-for-byte clone; re-grounding must
        // never splice into or reorder the verbatim survivor region.
        if (!continueMode) next = [...next, ...selected.tail];
        if (lastUserRequest) {
          next.push({ ...cloneValue(lastUserRequest), _memdaSynthetic: 'overflow-replay' });
        }
        return next;
      };
      let compactedMessages = buildCompactedMessages();
      let tokensAfter = this._estimateMessages(compactedMessages);
      while (pinnedUserTurns.length > 0 && tokensAfter > compactedBudget) {
        pinnedUserTurns = pinnedUserTurns.slice(1);
        compactedMessages = buildCompactedMessages();
        tokensAfter = this._estimateMessages(compactedMessages);
      }
      // Strict is intentional: repair must happen before this point. A result
      // that cannot pass the provider's positional protocol is never persisted
      // and never swapped into the active request.
      assertToolPairing(compactedMessages, { strict: true });
      const providerContext = {
        provider: this.provider?.type || this.provider?.provider || this.provider?.providerType || '',
        model: this.model || this.provider?.model || '',
      };
      const wireMessages = toWireMessages(compactedMessages, providerContext);
      assertWireMessages(wireMessages, providerContext);
      assertToolPairing(wireMessages, { ...providerContext, strict: true });
      return {
        mode,
        summary,
        summaryMessages,
        userMessage,
        assistantMessage,
        pinnedUserTurns,
        compactedMessages,
        tokensAfter,
        selection: selected,
        summaryDegraded: summaryDiagnostics.degraded,
        summaryDegradedReason: summaryDiagnostics.reason,
      };
    };

    // At near-full occupancy, the gentler verbatim-tail pass is all
    // but guaranteed to miss the 15% shrink floor (the tail alone can exceed
    // it). Skip straight to the Codex-minimal shape — recent human turns +
    // summary, no verbatim tool output — so the very first attempt already
    // structurally clears the floor instead of wasting an LLM round-trip on
    // a pass that's certain to fail the shrink guard.
    const isNearFull = tailMode !== 'continue'
      && tokensBefore >= this.contextWindow * this.nearFullFraction;
    if (isNearFull) {
      selection = this._minimalNearFullSelection(repairedMessages);
    }

    let passMode = tailMode === 'continue' ? 'continue' : (isNearFull ? 'full_summarize' : 'preserve');
    let pass;
    try {
      pass = await runPass(passMode, selection);
    } catch (err) {
      // A cut-related pairing failure can only widen the protected suffix. Do
      // one deterministic retry from the previous safe boundary; never narrow.
      if (err?.code !== 'MEMDA_UNPAIRED_TOOL_BLOCKS' || passMode !== 'preserve' || selection.tailStartIndex <= 0) throw err;
      const widerStart = widenCutToPairBoundary(repairedMessages, selection.tailStartIndex - 1);
      selection = selectionFromStart(this, repairedMessages, widerStart);
      pass = await runPass(passMode, selection);
    }

    const requiredSavings = this.contextWindow * MIN_COMPACTION_SHRINK_FRACTION;
    const shrinkGuardApplies = enforceShrinkGuard === true
      || (enforceShrinkGuard !== false && (tokensBefore >= compactedBudget || hardOverflow || reason === 'token_pressure'));
    // When the guard applies, a pass that GROWS the history —
    // or otherwise fails to clear `requiredSavings` — is already rejected by
    // this arithmetic: if `tokensBefore` was already comfortably under
    // budget (< requiredSavings), no candidate can ever satisfy
    // `tokensBefore - candidate.tokensAfter >= requiredSavings`, so it
    // escalates through the ladder and terminates in the insufficient-shrink
    // abort below — the 43 -> 6,165 growth is structurally impossible here.
    // This is NOT weakened for callers that intentionally opt out of the
    // guard (e.g. chat's manual `/compact`, tailMode:'continue', which fixes
    // a small chunk of history at a time and legitimately trades a short
    // verbatim tail for a synthetic summary prefix even when that grows the
    // chunk in isolation) — real compaction paths
    // must not be weakened to fix the empty-history case.
    const savedEnough = (candidate) => candidate && (
      !shrinkGuardApplies || tokensBefore - candidate.tokensAfter >= requiredSavings
    );
    if (!savedEnough(pass) && passMode === 'preserve') {
      passMode = 'full_summarize';
      pass = await runPass(passMode, selection);
    } else if (!savedEnough(pass) && passMode === 'continue') {
      passMode = 'full_summarize_continue';
      pass = await runPass(passMode, selection);
    }
    // The pre-ladder dead end. Rather than aborting the whole turn,
    // escalate deterministically — evict the largest reducible items (rung
    // 1), then drop-oldest-non-pinned-until-fits (rung 2), then a bounded
    // fresh-window rollover (rung 3, terminal). North star: a context
    // overflow must never surface as agent_runtime_failed.
    if (!savedEnough(pass) && isCompactionLadderEnabled()) {
      const laddered = await this._runShrinkLadder({
        pass,
        tokensBefore,
        requiredSavings,
        repairedMessages,
        compactionId,
        lastUserRequest,
        planGrounding,
        canonicalGrounding,
        continuationGrounding,
        state: {
          _compactionRolloverCount: Number(state?._compactionRolloverCount) || 0,
        },
      });
      if (laddered) pass = laddered;
    }
    if (!savedEnough(pass)) {
      const tokensAfter = pass?.tokensAfter ?? tokensBefore;
      preparationDiagnostics.push({
        type: 'shrink_abort', reason, tokensBefore, tokensAfter,
      });
      const aborted = {
        compacted: false,
        reason: 'insufficient_shrink',
        code: 'MEMDA_COMPACTION_INSUFFICIENT_SHRINK',
        message: 'Context compaction could not free at least 15% of the model window after one stronger full-summary attempt. The turn stopped cleanly to avoid a compaction loop.',
        messages: originalMessages,
        tokensBeforeCompaction: tokensBefore,
        tokensAfterCompaction: tokensAfter,
        contextWindowSource: this.contextWindowSource,
        preparationDiagnostics,
      };
      return aborted;
    }

    const {
      summary,
      summaryMessages,
      userMessage,
      assistantMessage,
      pinnedUserTurns,
      compactedMessages,
      tokensAfter,
    } = pass;
    const timestamp = this.now();
    const metadata = {
      compactionId,
      reason,
      sessionId,
      cwd,
      timestamp,
      compaction_user_id: newId('compaction_user'),
      compaction_assistant_id: newId('compaction_assistant'),
      tail_start_id: pass.selection.tailStartId,
      tail_start_index: pass.selection.tailStartIndex,
      tail_message_ids: pass.selection.tail.map((msg, index) => getMessageId(msg, pass.selection.tailStartIndex + index)),
      tail_mode: (pass.mode === 'continue' || pass.mode === 'full_summarize_continue') ? 'continue' : 'preserve',
      compaction_mode: pass.mode.startsWith('full_summarize') ? 'full_summarize' : pass.mode,
      compacted_message_count: summaryMessages.length,
      retained_message_count: (pass.mode === 'continue' || pass.mode === 'full_summarize_continue') ? 1 : pass.selection.tail.length,
      pinned_user_turn_count: pinnedUserTurns.length,
      near_full: isNearFull,
      ladder_rung: pass.ladderRung || null,
      overflow_replayed: Boolean(lastUserRequest),
      tokens_before: tokensBefore,
      tokens_after: tokensAfter,
      context_window_source: this.contextWindowSource,
      summary,
      summary_degraded: Boolean(pass.summaryDegraded),
      summary_degraded_reason: pass.summaryDegradedReason || null,
      rollover_count: pass.ladderRung === 'rollover'
        ? (Number(state?._compactionRolloverCount) || 0) + 1
        : Number(state?._compactionRolloverCount) || 0,
    };

    const result = {
      compacted: true,
      messages: compactedMessages,
      summary,
      summaryDegraded: Boolean(pass.summaryDegraded),
      summaryDegradedReason: pass.summaryDegradedReason || null,
      userMessage,
      assistantMessage,
      tailStartId: pass.selection.tailStartId,
      metadata,
      tokensBeforeCompaction: tokensBefore,
      tokensAfterCompaction: tokensAfter,
      contextWindowSource: this.contextWindowSource,
      preparationDiagnostics,
    };
    return result;
  }

  // Compatibility for preparation-only callers while they migrate to the
  // explicit name. This method intentionally has no commit side effects.
  async compact(messages = [], options = {}) {
    return this.prepare(messages, options);
  }

  remapTailStartId(compaction, idMap = {}, forkMessages = []) {
    return remapTailStartId(compaction, idMap, forkMessages);
  }

  /**
   * Escalation ladder. Called only when the strongest ordinary pass
   * (`pass`) still hasn't cleared the 15% shrink floor. Runs at most one
   * rung past what's needed: rung 1 (evict the largest reducible tool
   * outputs, protected-recent window relaxed) -> rung 2 (drop-oldest-
   * non-pinned-until-fits) -> rung 3 (terminal: fresh-window rollover).
   * Returns a `pass`-shaped object (same fields `compact()` destructures)
   * or null if the ladder could not improve on `pass` at all (the caller's
   * existing dead-end abort remains the final safety net).
   */
  async _runShrinkLadder({
    pass, tokensBefore, requiredSavings, repairedMessages, compactionId,
    lastUserRequest, planGrounding, canonicalGrounding, continuationGrounding, state,
  } = {}) {
    if (!pass) return null;
    const continueMode = pass.mode === 'continue' || pass.mode === 'full_summarize_continue';
    const savedEnoughLocal = (tokensAfter) => tokensBefore - tokensAfter >= requiredSavings;

    // Rung 1: evict the largest reducible tool outputs across the WHOLE
    // candidate result, relaxing the protected-recent window entirely
    // (protectTokens: 0). prune() only rewrites tool_result CONTENT, so
    // this can never orphan a tool_use/tool_result pair.
    const rung1 = this.prune(pass.compactedMessages, { protectTokens: 0 });
    let candidateMessages = rung1.pruned ? rung1.messages : pass.compactedMessages;
    let tokensAfter = this._estimateMessages(candidateMessages);
    let rung = 'evict_largest';
    let selection = pass.selection;

    if (!savedEnoughLocal(tokensAfter) && !continueMode && Array.isArray(pass.selection?.tail)) {
      // Rung 2: drop-oldest-non-pinned-until-fits. Re-select a SMALLER
      // verbatim tail (below the ordinary tail budget) from the repaired
      // history, always preserving the synthetic prefix (cache prefix +
      // summary) and the newest turn.
      const prefixLen = Math.max(0, pass.compactedMessages.length - pass.selection.tail.length - (lastUserRequest ? 1 : 0));
      const prefix = pass.compactedMessages.slice(0, prefixLen);
      const initialBudget = Math.max(1, this._estimateMessages(pass.selection.tail));
      const rung2 = this._ladderDropOldest({
        prefix, repairedMessages, initialTailBudget: initialBudget,
        tokensBefore, requiredSavings, lastUserRequest,
      });
      if (rung2) {
        candidateMessages = rung2.messages;
        tokensAfter = rung2.tokensAfter;
        rung = 'drop_oldest';
        selection = {
          ...pass.selection,
          tail: rung2.tail,
          tailStartIndex: rung2.tailStartIndex,
          tailStartId: rung2.tail.length ? getMessageId(rung2.tail[0], rung2.tailStartIndex) : null,
        };
      }
    }

    if (savedEnoughLocal(tokensAfter)) {
      try {
        assertToolPairing(candidateMessages, { strict: true });
        return { ...pass, compactedMessages: candidateMessages, tokensAfter, selection, ladderRung: rung };
      } catch {
        /* expected: assertToolPairing(strict) throws when this rung's trim orphaned a
           tool_use/tool_result pair; an unpaired transcript would be rejected by the
           provider, so we discard this candidate and the caller gets the rung-3
           fresh-window rollover built below instead. */
      }
    }

    // Rung 3 (terminal): fresh-window rollover. Bounded to
    // MAX_LADDER_ROLLOVERS_PER_CALL — the ladder is a straight-line
    // escalation within one compact() call and never recurses, so this
    // counter is defense in depth, not a normal operating limit.
    const rolloverCount = (state && typeof state === 'object' && Number(state._compactionRolloverCount)) || 0;
    if (rolloverCount >= MAX_LADDER_ROLLOVERS_PER_CALL) return null;
    const rolloverUserTurn = lastUserRequest || lastRealUserRequest(repairedMessages);
    const rollover = this._buildRolloverMessages({
      compactionId, summary: pass.summary, lastUserRequest: rolloverUserTurn,
      planGrounding, canonicalGrounding, continuationGrounding,
    });
    try {
      assertToolPairing(rollover.messages, { strict: true });
    } catch {
      return null;
    }
    if (state && typeof state === 'object') state._compactionRolloverCount = rolloverCount + 1;
    const rolloverTokensAfter = this._estimateMessages(rollover.messages);
    return {
      ...pass,
      mode: 'rollover',
      userMessage: rollover.userMessage,
      assistantMessage: rollover.assistantMessage,
      pinnedUserTurns: [],
      compactedMessages: rollover.messages,
      tokensAfter: rolloverTokensAfter,
      selection: {
        head: [],
        tail: rollover.messages,
        tailStartIndex: 0,
        tailStartId: getMessageId(rollover.messages[0], 0),
        tailTokens: rolloverTokensAfter,
        headTokens: 0,
      },
      ladderRung: 'rollover',
    };
  }

  /**
   * Rung 2 helper: iteratively re-select a smaller verbatim tail (halving
   * the token budget each round, bounded iterations) and re-run rung 1's
   * aggressive eviction over the smaller candidate, until the shrink floor
   * clears or the tail can't shrink further (a single pinned tool pair
   * spans it). Returns the best candidate found even if still short — the
   * caller's rung 3 rollover is the guaranteed backstop.
   */
  _ladderDropOldest({ prefix, repairedMessages, initialTailBudget, tokensBefore, requiredSavings, lastUserRequest }) {
    let budget = Math.max(1, Math.floor(initialTailBudget / 2));
    let best = null;
    for (let i = 0; i < 8 && budget >= 1; i += 1) {
      const selection = this.selectTail(repairedMessages, { tailTokenBudget: budget, keepRecentUserTurns: 0 });
      let candidateMessages = [...prefix, ...selection.tail];
      if (lastUserRequest) {
        candidateMessages = [...candidateMessages, { ...cloneValue(lastUserRequest), _memdaSynthetic: 'overflow-replay' }];
      }
      const rungPrune = this.prune(candidateMessages, { protectTokens: 0 });
      candidateMessages = rungPrune.pruned ? rungPrune.messages : candidateMessages;
      const tokensAfter = this._estimateMessages(candidateMessages);
      best = { messages: candidateMessages, tokensAfter, tail: selection.tail, tailStartIndex: selection.tailStartIndex };
      if (tokensBefore - tokensAfter >= requiredSavings) return best;
      if (selection.tailStartIndex <= 0 || selection.tail.length <= 1) break;
      budget = Math.max(1, Math.floor(budget / 2));
    }
    return best;
  }

  /**
   * Rung 3 helper: the terminal fresh-window rollover shape — a short,
   * user-visible notice + the handoff summary (+ durable plan/continuation
   * grounding) + the actual driving user request. No verbatim tool output
   * at all, so pairing is trivially satisfied and the shrink is guaranteed.
   */
  _buildRolloverMessages({ compactionId, summary, lastUserRequest, planGrounding, canonicalGrounding, continuationGrounding }) {
    const userMessage = {
      role: 'user',
      content: `[Compaction:${compactionId}] Context was full and could not be safely reduced further. Continuing in a fresh context window — prior work is summarized below.`,
    };
    const assistantMessage = { role: 'assistant', content: `${compactionSummaryHeader()}${summary || ''}` };
    const messages = [userMessage, assistantMessage];
    const grounding = [
      process.env.MEMDA_CODING_COMPACT_V2 !== '0' ? canonicalGrounding : '',
      planGrounding,
      continuationGrounding,
    ].filter(Boolean).join('\n\n').trim();
    if (grounding) {
      messages.push({ role: 'user', content: grounding, _memdaSynthetic: 'post-compaction-grounding' });
    }
    if (lastUserRequest) {
      messages.push({ ...cloneValue(lastUserRequest), _memdaSynthetic: 'overflow-replay' });
    }
    return { messages, userMessage, assistantMessage };
  }

  // `diagnostics`, when passed, is mutated in place with `{ degraded, reason }`
  // so the caller can tell "compacted with a model summary" apart from
  // "compacted mechanically because the model call failed" — without
  // changing this method's return type (a bare string), which existing
  // callers/tests rely on.
  async _summarize(messages, selection, { previousSummary = '', stronger = false, diagnostics = null } = {}) {
    const historyText = messages.map(formatMessageForSummary).join('\n\n');
    const fallback = fallbackSummary(historyText, selection);
    if (!this.provider || typeof this.provider.chat !== 'function') return fallback;

    try {
      const { chunks, omittedChars } = selectSummaryChunks(historyText, SUMMARY_CHUNK_CHARS, SUMMARY_MAX_CHUNKS);
      let carry = '';
      for (const chunk of chunks) {
        carry = await this._summarizeChunk(chunk, carry, { previousSummary, stronger });
      }
      if (!isStructuredCompactionSummary(carry)) {
        // REPORT: the provider answered but not in the required structured
        // shape. Degrade to the mechanical fallback and say why — this is
        // still a silent-content-loss risk for the user if unreported.
        if (diagnostics) {
          diagnostics.degraded = true;
          diagnostics.reason = 'The model summary was malformed (missing required sections) and was replaced with a mechanical summary.';
        }
        return fallback;
      }
      return omittedChars > 0
        ? appendSummaryBreadcrumb(carry, `${omittedChars} chars of mid-history were omitted during compaction.`)
        : carry;
    } catch (err) {
      // REPORT (not RETHROW): the provider call itself failed — auth, 403,
      // timeout, whatever. Compaction still degrades to the mechanical
      // fallback rather than hard-failing a long session, but the failure
      // must be visible to the caller instead of silently swallowed, so
      // /compact can tell the user the model was never consulted and why.
      if (diagnostics) {
        diagnostics.degraded = true;
        diagnostics.reason = describeSummarizationFailure(err);
      }
      return fallback;
    }
  }

  async _summarizeChunk(chunkText, carrySummary, { previousSummary = '', stronger = false } = {}) {
    const baseInstructions = loadPromptText('compact.md') || 'Summarize the compacted Memda coding history. Preserve decisions, file paths, commands, tool findings, failures, and unfinished work. Do not include a preamble.';
    const compactInstructions = stronger
      ? `${baseInstructions}\nThis is the one final shrink-recovery pass. Compress aggressively, omit re-derivable detail, and keep only task-critical state in every required section.`
      : baseInstructions;
    const seed = previousSummary && !carrySummary
      ? `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`
      : '';
    const prompt = carrySummary
      ? `${compactInstructions}\n\nSUMMARY SO FAR:\n${carrySummary}\n\nNEXT PART OF HISTORY:\n${chunkText}`
      : `${seed}${compactInstructions}\n\nCOMPACTED HISTORY:\n${chunkText}`;
    const response = await this.provider.chat({
      model: this.model,
      messages: [{ role: 'user', content: prompt }],
      maxTokens: stronger ? 600 : 1200,
      metadata: { purpose: 'compaction' },
      promptCache: true,
    });
    return textFromContent(response?.content || '').trim();
  }
}

// Turn a provider-call failure (auth/403/timeout/network/whatever) into a
// short, human-readable reason the user-facing /compact confirmation can
// name. Reuses the shared classifier so the wording matches how the rest of
// Memda already describes provider failures (e.g. "route_forbidden") —
// this module does not own that vocabulary, it only borrows it.
function describeSummarizationFailure(err) {
  try {
    const { classifyProviderError, providerLabel } = require('../llm/provider-error');
    const classified = classifyProviderError(err, {});
    const label = providerLabel(classified?.provider || '');
    const type = classified?.type ? String(classified.type) : '';
    const status = classified?.status ? ` HTTP ${classified.status}` : '';
    const detail = classified?.message || err?.message || String(err || 'unknown error');
    const tag = [label, type].filter(Boolean).join(' ');
    return `${tag ? `${tag}${status}: ` : ''}${detail}`.trim();
  } catch {
    // expected: classification is best-effort scaffolding around the raw
    // error message — if it throws, the raw message is still truthful.
    return (err && err.message) ? String(err.message) : String(err || 'unknown error');
  }
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === 'string' ? block : String(block?.text || '')))
      .join('\n');
  }
  return content == null ? '' : String(content);
}

/**
 * Split history into chunks for chained summarization. When over budget,
 * keep the oldest chunks (original task framing) plus the newest chunk and
 * report how much of the middle was dropped.
 */
function selectSummaryChunks(text, chunkSize = SUMMARY_CHUNK_CHARS, maxChunks = SUMMARY_MAX_CHUNKS) {
  const value = String(text || '');
  if (value.length <= chunkSize) return { chunks: [value], omittedChars: 0 };
  const all = [];
  for (let i = 0; i < value.length; i += chunkSize) all.push(value.slice(i, i + chunkSize));
  if (all.length <= maxChunks) return { chunks: all, omittedChars: 0 };
  const kept = [...all.slice(0, maxChunks - 1), all[all.length - 1]];
  const omittedChars = value.length - kept.reduce((sum, chunk) => sum + chunk.length, 0);
  return { chunks: kept, omittedChars };
}

function remapTailStartId(compaction, idMap = {}, forkMessages = []) {
  const oldTailId = compaction?.tailStartId || compaction?.tail_start_id || compaction?.metadata?.tail_start_id || null;
  if (!oldTailId) return null;
  if (idMap[oldTailId]) return idMap[oldTailId];

  const forkIds = new Set((forkMessages || []).map((msg, index) => getMessageId(msg, index)).filter(Boolean));
  if (forkIds.has(oldTailId)) return oldTailId;

  const tailIds = compaction?.tailMessageIds || compaction?.tail_message_ids || compaction?.metadata?.tail_message_ids || [];
  for (const id of tailIds) {
    if (idMap[id]) return idMap[id];
    if (forkIds.has(id)) return id;
  }
  return forkMessages.length > 0 ? getMessageId(forkMessages[0], 0) : null;
}

function getMessageId(message, index = 0) {
  return message?.id || message?.uuid || message?.messageId || message?.message_id || `msg_${index}`;
}

function cloneMessages(messages) {
  return (messages || []).map((msg) => cloneValue(msg));
}

function cloneValue(value) {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value));
}

function selectionFromStart(service, messages, requestedStart) {
  const tailStartIndex = widenCutToPairBoundary(messages, requestedStart);
  const head = messages.slice(0, tailStartIndex);
  const tail = messages.slice(tailStartIndex);
  return {
    head: cloneMessages(head),
    tail: cloneMessages(tail),
    tailStartIndex,
    tailStartId: tail.length ? getMessageId(messages[tailStartIndex], tailStartIndex) : null,
    tailTokens: service._estimateMessages(tail),
    headTokens: service._estimateMessages(head),
  };
}

// A genuine HUMAN instruction turn — not a tool_result container (Anthropic puts
// tool_result blocks in user-role messages), not a synthetic [SYSTEM]/[Compaction]
// nudge, not a pruned placeholder.
function isHumanUserTurn(message) {
  if (!message || message.role !== 'user') return false;
  if (NON_HUMAN_SYNTHETIC_MESSAGES.has(message._memdaSynthetic)) return false;
  if (Array.isArray(message.content) && message.content.some((b) => b && (b.type === 'tool_result' || b.type === 'tool_use'))) {
    return false;
  }
  const text = textFromContent(message.content || '');
  if (!text.trim()) return false;
  if (/^\s*\[(?:Compaction:|SYSTEM\])/.test(text)) return false;
  if (/^\s*\[pruned /.test(text)) return false;
  return true;
}

// Pick the most-recent human turns from `headMessages` that fit `tokenBudget`,
// returned in original order (verbatim clones) to pin past a compaction.
function selectPinnedUserTurns(headMessages, {
  tokenBudget = DEFAULT_PIN_USER_TURN_TOKENS,
  estimateMessages = estimateMessagesTokens,
} = {}) {
  const human = (headMessages || []).filter(isHumanUserTurn);
  const picked = [];
  let tokens = 0;
  for (let i = human.length - 1; i >= 0; i--) {
    const t = estimateMessages([human[i]]);
    if (picked.length && tokens + t > tokenBudget) break;
    picked.push(human[i]);
    tokens += t;
  }
  picked.reverse();
  return picked.map((msg) => cloneValue(msg));
}

function formatMessageForSummary(message, index) {
  const role = message?.role || 'unknown';
  const id = getMessageId(message, index);
  return `${role} (${id}): ${textFromContent(message?.content || '').slice(0, 12000)}`;
}

function fallbackSummary(historyText, selection) {
  const line = `Compacted ${selection.head.length} older messages before tail ${selection.tailStartId}.`;
  if (!historyText) return line;
  const max = 4000;
  const body = historyText.length > max ? historyText.slice(-max) : historyText;
  return ensureStructuredSummary(`${line}\n\n${body}`);
}

function ensureStructuredSummary(summary) {
  const text = String(summary || '').trim();
  if (isStructuredCompactionSummary(text)) return text;
  return [
    '<compaction-summary>',
    `  <session-intent>${escapeSummaryText(firstLine(text) || 'Earlier context was compacted.')}</session-intent>`,
    `  <action-sequence>${escapeSummaryText(text.slice(0, 1800) || 'No action sequence available.')}</action-sequence>`,
    '  <artifact-trail>No artifact trail was available in the fallback summary.</artifact-trail>',
    '  <breadcrumbs>Re-read files or rerun commands named in the recent tail if exact detail is needed.</breadcrumbs>',
    '  <open-questions>Unknown from fallback summary.</open-questions>',
    '</compaction-summary>',
  ].join('\n');
}

const REQUIRED_COMPACTION_SECTIONS = Object.freeze([
  'session-intent',
  'action-sequence',
  'artifact-trail',
  'breadcrumbs',
  'open-questions',
]);

function isStructuredCompactionSummary(summary) {
  const text = String(summary || '').trim();
  if (!/^<compaction-summary>[\s\S]*<\/compaction-summary>$/i.test(text)) return false;
  return REQUIRED_COMPACTION_SECTIONS.every((section) => {
    const match = text.match(new RegExp(`<${section}>([\\s\\S]*?)<\\/${section}>`, 'i'));
    return Boolean(match && match[1].trim());
  });
}

function appendSummaryBreadcrumb(summary, note) {
  return String(summary).replace(
    /<\/breadcrumbs>/i,
    ` ${escapeSummaryText(note)}</breadcrumbs>`,
  );
}

function applyPostCompactionGrounding(messages = [], grounding = '') {
  const block = String(grounding || '').trim();
  if (!block) return messages;
  const withoutOld = (messages || []).filter((msg) => msg?._memdaSynthetic !== 'post-compaction-grounding');
  const idx = findLastRealUserTurn(withoutOld);
  const groundingMessage = {
    role: 'user',
    content: block,
    _memdaSynthetic: 'post-compaction-grounding',
  };
  const insertAt = idx >= 0 ? idx : withoutOld.length;
  return [
    ...withoutOld.slice(0, insertAt),
    groundingMessage,
    ...withoutOld.slice(insertAt),
  ];
}

function findLastRealUserTurn(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isHumanUserTurn(messages[i])) return i;
  }
  return -1;
}

function lastRealUserRequest(messages = []) {
  const index = findLastRealUserTurn(messages);
  return index >= 0 ? cloneValue(messages[index]) : null;
}

function lastPriorOverflowReplay(messages = []) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user' || message?._memdaSynthetic !== 'overflow-replay') continue;
    if (!String(textFromContent(message.content || '')).trim()) continue;
    return cloneValue(message);
  }
  return null;
}

function firstLine(text) {
  return String(text || '').split('\n').map((line) => line.trim()).find(Boolean) || '';
}

function escapeSummaryText(text) {
  return String(text || '').replace(/[<>]/g, '');
}

/**
 * Resolve a real-usage seed for the compaction trigger when there is
 * no provider-reported occupancy yet (typically pre-turn-0 of a resumed
 * session — see coding-orchestrator.js `lastTurnRawUsage`). Never silently
 * hand the caller a bare chars/4 estimate as if it were ground truth:
 *
 *   1. A persisted usage snapshot the caller already has (CTM wires
 *      this in once it ships) — trusted as-is.
 *   2. A cheap provider-native token count, if the provider exposes one
 *      (feature-detected via `provider.countTokens`; no bundled provider
 *      implements this today, so this rung is a no-op until one does).
 *   3. The SAME chars/4 estimate shouldCompact/shouldPrune would compute
 *      internally anyway (`_measuredTokens` already falls back to it) —
 *      returned with `degraded: true` so the caller can log/telemetry the
 *      fact that no independent real number was available, instead of
 *      silently trusting it.
 */
async function resolveResumeInputTokenSeed({
  persistedContextTokens = null,
  provider = null,
  model = '',
  system = '',
  messages = [],
  systemTokens = 0,
  estimateMessages = estimateMessagesTokens,
} = {}) {
  const persisted = Number(persistedContextTokens);
  if (Number.isFinite(persisted) && persisted > 0) {
    return { tokens: persisted, source: 'persisted_snapshot', degraded: false };
  }
  if (provider && typeof provider.countTokens === 'function') {
    try {
      const counted = await provider.countTokens({ model, system, messages });
      const value = Number(counted?.totalTokens ?? counted?.total_tokens ?? counted);
      if (Number.isFinite(value) && value > 0) {
        return { tokens: value, source: 'provider_count', degraded: false };
      }
    } catch {
      /* expected: provider.countTokens() throws on transport/auth failure or on a provider
         that does not implement the count endpoint; the caller still gets a token figure
         from the chars estimate below, explicitly flagged source:'chars_estimate',
         degraded:true so downstream can see the count was not authoritative. */
    }
  }
  const estimated = Math.max(0, Number(systemTokens) || 0) + estimateMessages(messages);
  return { tokens: estimated, source: 'chars_estimate', degraded: true };
}

module.exports = {
  CompactionService,
  remapTailStartId,
  getMessageId,
  selectSummaryChunks,
  selectPinnedUserTurns,
  isHumanUserTurn,
  ensureStructuredSummary,
  isStructuredCompactionSummary,
  applyPostCompactionGrounding,
  findLastRealUserTurn,
  widenCutToPairBoundary,
  getCompactionStats,
  isCompactionLadderEnabled,
  resolveResumeInputTokenSeed,
  DEFAULT_THRESHOLD,
  DEFAULT_TAIL_TOKEN_BUDGET,
  MIN_COMPACTION_SHRINK_FRACTION,
  COMPACTION_CONTINUATION_NUDGE,
  DEFAULT_KEEP_RECENT_USER_TURNS,
  DEFAULT_PRUNE_THRESHOLD,
  DEFAULT_PRUNE_PROTECT_TOKENS,
  DEFAULT_PRUNE_MAX_TOOL_OUTPUT_CHARS,
  DEFAULT_PRUNE_PROTECTED_TOOLS,
  DEFAULT_NEAR_FULL_FRACTION,
  DEFAULT_NEAR_FULL_USER_TOKEN_BUDGET,
  MAX_LADDER_ROLLOVERS_PER_CALL,
  estimateTokens,
  SUMMARY_PROVENANCE_PREFIX,
  SUMMARY_PROVENANCE_PREFIX_LEGACY,
  isCompactionSummaryText,
};
