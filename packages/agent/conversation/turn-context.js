'use strict';

const { estimateMessagesTokens } = require('../context/token-counter');
const { textOf } = require('./content-text');
// boundSeed's window fallback is the resolver's floor, not a second bare 200000 literal.
// Requires the zero-deps core, not lib/model-facts.js -- that would close a module cycle back here.
const { FLOOR_CONTEXT_WINDOW } = require('../lib/model-facts-core');
const {
  insertUnansweredTurnMarkers,
  dropDuplicateCurrentTurns,
} = require('./unanswered-turn-marker');

const SEED_BUDGET_FRACTION = 0.6;
const DEFAULT_CHAT_CONTEXT_TOKEN_BUDGET = 48_000;
let clientContextRejected = 0;
const pairRepairCounters = {
  missing_result: 0,
  orphan_result: 0,
  interleaved: 0,
};
let pairRepairTelemetry = null;
let pairRepairTelemetryLoaded = false;

function getContextValidationStats() {
  return {
    clientContextRejected,
    memda_pair_repairs: { ...pairRepairCounters },
  };
}

function isToolUseBlock(block) {
  return block && block.type === 'tool_use' && block.id;
}

function isToolResultBlock(block) {
  return block && block.type === 'tool_result' && block.tool_use_id;
}

function toBlocks(content) {
  if (Array.isArray(content)) return content.slice();
  if (typeof content === 'string' && content) return [{ type: 'text', text: content }];
  return [];
}

function normalizeAttachmentBlocks(blocks) {
  return Array.isArray(blocks) ? blocks.filter((block) => block && block.type) : [];
}

function hasAttachmentBlock(content) {
  return Array.isArray(content)
    && content.some((block) => block && ['image', 'image_url', 'document', 'audio'].includes(block.type));
}

function contentWithAttachmentBlocks(promptText, attachmentBlocks) {
  const attachments = normalizeAttachmentBlocks(attachmentBlocks);
  if (!attachments.length) return promptText;
  const content = [];
  if (promptText) content.push({ type: 'text', text: promptText });
  for (const block of attachments) content.push(block);
  return content;
}

function isPromptUserMessage(message, promptText) {
  return !!(message && message.role === 'user' && textOf(message.content) === promptText);
}

function mergeContent(a, b) {
  if (typeof a === 'string' && typeof b === 'string') return `${a}\n\n${b}`;
  return [...toBlocks(a), ...toBlocks(b)];
}

function cloneContent(content) {
  if (Array.isArray(content)) {
    return content.map((block) => (block && typeof block === 'object' ? { ...block } : block));
  }
  return content;
}

function normalizeMessage(message) {
  if (!message || (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'system')) return null;
  const content = Object.prototype.hasOwnProperty.call(message, 'content') ? message.content : message.text;
  return {
    ...message,
    role: message.role,
    content: cloneContent(content),
  };
}

function messageIdOf(message) {
  return message?.id || message?.uuid || message?.message_id || message?.messageId || null;
}

function parentIdOf(message) {
  return message?.parent_uuid || message?.parentUuid || message?.parent_id || message?.parentId || null;
}

function rebuildPaired(messages) {
  const useIds = new Set();
  const resultIds = new Set();
  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (isToolUseBlock(block)) useIds.add(block.id);
      else if (isToolResultBlock(block)) resultIds.add(block.tool_use_id);
    }
  }
  const validIds = new Set();
  for (const id of useIds) if (resultIds.has(id)) validIds.add(id);

  const out = [];
  for (const msg of messages) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
    const role = msg.role;
    if (typeof msg.content === 'string') {
      if (msg.content) out.push({ ...msg, role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    const blocks = [];
    for (const block of msg.content) {
      if (isToolUseBlock(block)) {
        if (validIds.has(block.id)) blocks.push(block);
      } else if (isToolResultBlock(block)) {
        if (validIds.has(block.tool_use_id)) blocks.push(block);
      } else if (block && block.type === 'text' && typeof block.text === 'string' && block.text) {
        blocks.push(block);
      } else if (block && block.type) {
        blocks.push(block);
      }
    }
    if (blocks.length) out.push({ ...msg, role, content: blocks });
  }
  return out;
}

function synthesizeInterruptedToolResults(messages, reason = DEFAULT_INTERRUPTED_REASON) {
  const pending = new Map();
  const answered = new Set();
  for (const msg of messages || []) {
    if (!Array.isArray(msg?.content)) continue;
    for (const block of msg.content) {
      if (isToolUseBlock(block)) pending.set(String(block.id), block);
      else if (isToolResultBlock(block)) answered.add(String(block.tool_use_id));
    }
  }
  const missing = [...pending.values()].filter((block) => !answered.has(String(block.id)));
  if (!missing.length) return messages;
  return [
    ...messages,
    {
      role: 'user',
      synthetic: true,
      content: missing.map((block) => ({
        type: 'tool_result',
        tool_use_id: block.id,
        is_error: true,
        content: `${reason} Tool: ${block.name || 'unknown'}.`,
      })),
    },
  ];
}

const DEFAULT_INTERRUPTED_REASON = 'Interrupted before this tool result was recorded.';
const DEFAULT_PAIR_REPAIR_REASON = '[result lost — interrupted or compacted]';

function recordPairRepair(shape) {
  if (Object.prototype.hasOwnProperty.call(pairRepairCounters, shape)) {
    pairRepairCounters[shape] += 1;
    if (!pairRepairTelemetryLoaded) {
      pairRepairTelemetryLoaded = true;
      try { pairRepairTelemetry = require('../telemetry'); } catch { pairRepairTelemetry = null; }
    }
    try { pairRepairTelemetry?.track?.('memda_pair_repairs', { shape }); } catch {}
  }
}

/**
 * Return a repaired clone of provider history without mutating the canonical
 * transcript. Real results that landed late are moved next to their tool_use
 * so their audit evidence survives; only results with no matching call are
 * discarded. This function deliberately preserves non-wire message keys —
 * the provider wire sanitizer owns stripping those at its own boundary.
 */
function repairToolPairing(rawMessages, {
  reason = DEFAULT_PAIR_REPAIR_REASON,
  recordTelemetry = true,
} = {}) {
  const messages = Array.isArray(rawMessages)
    ? rawMessages.map((message) => (
      message && typeof message === 'object'
        ? { ...message, content: cloneContent(message.content) }
        : message
    ))
    : [];
  const usesById = new Map();
  const resultsById = new Map();

  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (isToolUseBlock(block) && !usesById.has(String(block.id))) {
        usesById.set(String(block.id), { message, block });
      } else if (isToolResultBlock(block)) {
        const id = String(block.tool_use_id);
        if (!resultsById.has(id)) resultsById.set(id, []);
        resultsById.get(id).push({ message, block });
      }
    }
  }

  const removeBlock = (message, block) => {
    if (!Array.isArray(message?.content)) return;
    const index = message.content.indexOf(block);
    if (index >= 0) message.content.splice(index, 1);
  };
  const note = (shape) => {
    if (recordTelemetry) recordPairRepair(shape);
  };

  // A result without any call is not meaningful provider history. Duplicate
  // results are also removed after the first canonical result is selected.
  for (const [id, occurrences] of resultsById) {
    if (usesById.has(id)) continue;
    for (const occurrence of occurrences) {
      removeBlock(occurrence.message, occurrence.block);
      note('orphan_result');
    }
    resultsById.delete(id);
  }

  // Walk backwards so inserting an immediately-following user message does
  // not invalidate assistant indexes still to be visited.
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const assistant = messages[messageIndex];
    if (!assistant || assistant.role !== 'assistant' || !Array.isArray(assistant.content)) continue;
    const uses = assistant.content.filter(isToolUseBlock);
    if (!uses.length) continue;

    let next = messages[messageIndex + 1];
    if (!next || next.role !== 'user') {
      next = { role: 'user', content: [] };
      messages.splice(messageIndex + 1, 0, next);
    } else if (!Array.isArray(next.content)) {
      next.content = toBlocks(next.content);
    }

    for (const use of uses) {
      const id = String(use.id);
      const occurrences = resultsById.get(id) || [];
      let selected = occurrences.find((entry) => entry.message === next) || occurrences[0] || null;
      if (!selected) {
        next.content.push({
          type: 'tool_result',
          tool_use_id: use.id,
          is_error: true,
          content: reason,
        });
        note('missing_result');
        continue;
      }

      if (selected.message !== next) {
        removeBlock(selected.message, selected.block);
        next.content.push(selected.block);
        selected = { message: next, block: selected.block };
        note('interleaved');
      }

      let keptSelected = false;
      for (const occurrence of occurrences) {
        if (!keptSelected && occurrence.block === selected.block) {
          keptSelected = true;
          continue;
        }
        removeBlock(occurrence.message, occurrence.block);
        note('orphan_result');
      }
    }
  }

  return messages.filter((message) => {
    if (!message || typeof message !== 'object') return false;
    if (Array.isArray(message.content)) return message.content.length > 0;
    return Boolean(message.content);
  });
}

// Final enforcement pass: guarantees POSITIONAL adjacency, not just global
// presence. Anthropic (and providers with the same contract) require that
// every assistant `tool_use` block is answered by a `tool_result` in the
// IMMEDIATELY FOLLOWING message — a tool_result anywhere else in the array
// does not satisfy the API. `messages` must already be user/assistant-only
// and strictly alternating (no two consecutive same-role messages), which is
// what the merge step above guarantees. Under that invariant, the message
// right after any assistant message is either the next user message or does
// not exist (assistant is last) — so this only ever needs to inject into (or
// append) a single following user message per assistant message.
function enforceToolAdjacency(messages, reason = DEFAULT_PAIR_REPAIR_REASON) {
  const out = repairToolPairing(messages, { reason });
  const collapsed = [];
  for (const msg of out) {
    const prev = collapsed[collapsed.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = mergeContent(prev.content, msg.content);
    } else {
      collapsed.push(msg);
    }
  }
  return collapsed;
}

function pairToolTrail(rawMessages, { synthesizeInterrupted = true } = {}) {
  let messages = Array.isArray(rawMessages)
    ? rawMessages.map(normalizeMessage).filter(Boolean)
    : [];
  if (synthesizeInterrupted) messages = repairToolPairing(messages);
  const maxIters = messages.length + 2;
  for (let guard = 0; guard < maxIters; guard += 1) {
    const rebuilt = rebuildPaired(messages);
    let start = 0;
    while (start < rebuilt.length && rebuilt[start].role !== 'user') start += 1;
    const sliced = start > 0 ? rebuilt.slice(start) : rebuilt;
    if (start === 0 && sliced.length === messages.length) {
      messages = sliced;
      break;
    }
    messages = sliced;
    if (sliced.length === 0) break;
  }

  const merged = [];
  for (const msg of messages) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = mergeContent(prev.content, msg.content);
    } else {
      merged.push({ ...msg, role: msg.role, content: cloneContent(msg.content) });
    }
  }
  let result = merged.map((msg) => ({ role: msg.role, content: cloneContent(msg.content) }));
  // The trailing-merge above only reunites an orphaned tool_use with a
  // synthetic result when they end up adjacent (e.g. both at the tail). A
  // mid-array orphan followed by a later well-formed turn survives the merge
  // untouched, which is malformed. This pass is the actual guarantee.
  if (synthesizeInterrupted) result = enforceToolAdjacency(result);
  return result;
}

function toolPairIds(message, type) {
  const ids = new Set();
  if (!Array.isArray(message?.content)) return ids;
  for (const block of message.content) {
    if (type === 'use' && isToolUseBlock(block)) ids.add(String(block.id));
    if (type === 'result' && isToolResultBlock(block)) ids.add(String(block.tool_use_id));
  }
  return ids;
}

// A tool-use message and the following tool-result message(s) are one atomic
// context unit. Token truncation may drop an old exchange, but never half of it.
function contextUnits(messages) {
  const units = [];
  for (let index = 0; index < messages.length; index += 1) {
    const pending = toolPairIds(messages[index], 'use');
    if (!pending.size) {
      units.push([messages[index]]);
      continue;
    }
    const unit = [messages[index]];
    for (index += 1; index < messages.length; index += 1) {
      const candidate = messages[index];
      unit.push(candidate);
      for (const id of toolPairIds(candidate, 'result')) pending.delete(id);
      if (!pending.size) break;
    }
    units.push(unit);
  }
  return units;
}

function toolPairsAreIntact(messages) {
  const uses = new Set();
  const results = new Set();
  for (const message of messages || []) {
    for (const id of toolPairIds(message, 'use')) uses.add(id);
    for (const id of toolPairIds(message, 'result')) results.add(id);
  }
  if (uses.size !== results.size) return false;
  for (const id of uses) if (!results.has(id)) return false;
  return true;
}

function boundMessagesByTokens(messages, tokenBudget) {
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0 || !messages.length) {
    return { messages, truncated: false };
  }
  const totalTokens = estimateMessagesTokens(messages);
  if (totalTokens <= tokenBudget) return { messages, truncated: false };

  const selected = [];
  let selectedTokens = 0;
  const units = contextUnits(messages);
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index];
    const unitTokens = estimateMessagesTokens(unit);
    // Always pin the newest atomic unit. This includes the current user turn
    // and any protocol tool results it must remain paired with.
    if (selected.length === 0 || selectedTokens + unitTokens <= tokenBudget) {
      selected.unshift(...unit);
      selectedTokens += unitTokens;
      continue;
    }
    break;
  }
  return { messages: pairToolTrail(selected), truncated: selected.length < messages.length };
}

function projectBranchMessages(messages, { parentUuid = null, currentMessageId = null, projectionRequested = false } = {}) {
  if (!Array.isArray(messages) || !messages.length) return messages || [];
  if (!parentUuid) {
    if (!projectionRequested || !currentMessageId) return messages;
    const current = messages.find((msg) => String(messageIdOf(msg) || '') === String(currentMessageId));
    return current ? [current] : messages;
  }
  const byId = new Map();
  for (const msg of messages) {
    const id = messageIdOf(msg);
    if (id) byId.set(String(id), msg);
  }
  if (!byId.size) return messages;
  const projected = [];
  const seen = new Set();
  let cursor = String(parentUuid);
  while (cursor && byId.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    const msg = byId.get(cursor);
    projected.push(msg);
    cursor = parentIdOf(msg) ? String(parentIdOf(msg)) : '';
  }
  if (!projected.length) return messages;
  projected.reverse();
  if (currentMessageId) {
    const current = messages.find((msg) => String(messageIdOf(msg) || '') === String(currentMessageId));
    if (current && !projected.some((msg) => String(messageIdOf(msg) || '') === String(currentMessageId))) {
      projected.push(current);
    }
  }
  return projected;
}

function validateClientContext(contextMessages, {
  parentUuid = null,
  currentMessageId = null,
  currentMessage = '',
} = {}) {
  if (!Array.isArray(contextMessages) || !contextMessages.length) {
    return { valid: false, reason: 'not_provided' };
  }
  if (!currentMessageId) return { valid: false, reason: 'current_message_id_missing' };
  const currentIndex = contextMessages.findIndex((message) => (
    String(messageIdOf(message) || '') === String(currentMessageId)
  ));
  if (currentIndex < 0) return { valid: false, reason: 'current_message_id_missing' };
  const current = contextMessages[currentIndex];
  if (current.role !== 'user') return { valid: false, reason: 'current_message_not_user' };
  if (String(parentIdOf(current) || '') !== String(parentUuid || '')) {
    return { valid: false, reason: 'parent_uuid_mismatch' };
  }
  if (textOf(current.content) !== String(currentMessage == null ? '' : currentMessage)) {
    return { valid: false, reason: 'current_message_text_mismatch' };
  }
  if (currentIndex !== contextMessages.length - 1) {
    return { valid: false, reason: 'current_message_not_tail' };
  }
  return { valid: true, reason: null };
}

function boundSeed(seed, compactionService, promptText, attachmentBlocks) {
  if (!compactionService || typeof compactionService !== 'object') return seed;
  const contextWindow = Number.isFinite(compactionService.contextWindow)
    ? compactionService.contextWindow
    : FLOOR_CONTEXT_WINDOW;
  const budget = Math.floor(contextWindow * SEED_BUDGET_FRACTION);
  if (estimateMessagesTokens(seed) <= budget) return seed;

  if (typeof compactionService.prune === 'function') {
    const pruned = compactionService.prune(seed);
    if (pruned && Array.isArray(pruned.messages)) seed = pruned.messages;
    if (estimateMessagesTokens(seed) <= budget) return seed;
  }

  if (typeof compactionService.selectTail === 'function') {
    const selected = compactionService.selectTail(seed, { tailTokenBudget: budget });
    if (selected && Array.isArray(selected.tail) && selected.tail.length) {
      let tail = pairToolTrail(selected.tail);
      const attachments = normalizeAttachmentBlocks(attachmentBlocks);
      const promptContent = contentWithAttachmentBlocks(promptText, attachments);
      if ((promptText || attachments.length) && !isPromptUserMessage(tail[tail.length - 1], promptText)) {
        tail.push({ role: 'user', content: promptContent });
        tail = pairToolTrail(tail);
      } else if (attachments.length && tail.length && isPromptUserMessage(tail[tail.length - 1], promptText) && !hasAttachmentBlock(tail[tail.length - 1].content)) {
        tail[tail.length - 1].content = promptContent;
      }
      if (tail.length) seed = tail;
    }
  }
  return seed;
}

// Turn-scoped evidence provenance. Default-ON in source per project
// convention (never `=== '1'`, never sourced from plist/.env).
const TURN_EVIDENCE_SCOPE_MARKER = '[carried over from an earlier turn — not re-verified this turn]';

function turnEvidenceScopeEnabled() {
  return process.env.MEMDA_TURN_EVIDENCE_SCOPE !== '0';
}

// Prefix inherited tool_result content with a provenance marker so the model
// can tell "restated from an earlier turn" apart from "established this turn".
//
// WHY EVERYTHING HERE IS INHERITED BY CONSTRUCTION: normalizeContextList runs
// exactly once per run, from buildInitialCodingMessages at seed time
// (coding-orchestrator.js:3423), and its `contextMessages` are the CTM
// projection of PRIOR turns. The current prompt is appended separately, and
// every message the run produces afterwards is messages.push()'d straight onto
// the live array — none of it ever re-enters this function. So a tool_result
// arriving here is prior-turn evidence, full stop.
//
// That matters because real context messages carry ONLY `role` and `content`:
// inherited messages have exactly those two keys, with none of the per-run
// fields an earlier draft gated on. An earlier draft gated on a per-message
// `runId` and was therefore INERT in production — it could never mark anything.
// `runId` is now an optional refinement: when a caller supplies one that matches
// `currentRunId` the message is treated as current and skipped (that is how
// the unit tests distinguish the two), but its ABSENCE means inherited, which
// is the production path.
//
// Idempotent: a tool_result already starting with the marker is left alone, so
// a later run inheriting this run's now-marked output does not double-prefix.
function markInheritedEvidence(seed, currentRunId) {
  if (!turnEvidenceScopeEnabled()) return seed;
  // WIRED: runAgentLoopInternal's buildInitialCodingMessages call
  // site (coding-orchestrator.js, the seed-build region ~:3468) now passes
  // `currentRunId: opts._journalRunId || sid` — the same run identity already
  // used for the coding activity log and terminal journal (see the identical
  // `opts._journalRunId || sessionId` pattern at coding-orchestrator.js:1524).
  // buildInitialCodingMessages (this file, buildInitialCodingMessages()) now
  // forwards `opts.currentRunId` into buildTurnContext, which already threaded
  // it into normalizeContextList (see buildTurnContext's `currentRunId` param
  // and its pass-through at the normalizeContextList() call above). So this
  // function receives a real run id on every coding turn, not just in tests.
  //
  // Real projected context messages carry only `{role, content}` — no `runId`
  // field — so the `message.runId === currentRunId` skip below is a no-op in
  // production; every message reaching here is prior-turn evidence by
  // construction (see the WHY EVERYTHING HERE IS INHERITED BY CONSTRUCTION
  // note above), and gets marked.
  if (currentRunId == null) return seed;
  if (!Array.isArray(seed) || !seed.length) return seed;
  return seed.map((message) => {
    if (!message || typeof message !== 'object') return message;
    if (Object.prototype.hasOwnProperty.call(message, 'runId')
      && message.runId === currentRunId) return message;
    if (!Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((block) => {
      if (!block || block.type !== 'tool_result' || typeof block.content !== 'string') return block;
      if (block.content.startsWith(TURN_EVIDENCE_SCOPE_MARKER)) return block;
      changed = true;
      return { ...block, content: `${TURN_EVIDENCE_SCOPE_MARKER}\n\n${block.content}` };
    });
    if (!changed) return message;
    return { ...message, content };
  });
}

function normalizeContextList(contextMessages, currentMessage, opts = {}) {
  const promptText = String(currentMessage == null ? '' : currentMessage);
  const attachments = normalizeAttachmentBlocks(opts.attachmentBlocks);
  const promptContent = contentWithAttachmentBlocks(promptText, attachments);
  let seed = Array.isArray(contextMessages) ? contextMessages : [];
  seed = projectBranchMessages(seed, {
    parentUuid: opts.parentUuid,
    currentMessageId: opts.currentMessageId,
    projectionRequested: opts.projectionRequested,
  });
  // Mark inherited (prior-run) tool_result evidence BEFORE the first
  // pairToolTrail() call: that call's final reduction (see pairToolTrail
  // above) strips every top-level message key except role/content, so any
  // per-message `runId` field is only readable here, on the raw seed. The
  // marker is baked into the tool_result's TEXT CONTENT, which survives
  // cloning/merging/stripping in both pairToolTrail passes below.
  seed = markInheritedEvidence(seed, opts.currentRunId);
  seed = pairToolTrail(insertUnansweredTurnMarkers(seed), { synthesizeInterrupted: opts.synthesizeInterrupted !== false });
  seed = dropDuplicateCurrentTurns(seed, promptText);
  if (promptText || attachments.length) {
    seed.push({ role: 'user', content: promptContent });
    seed = pairToolTrail(insertUnansweredTurnMarkers(seed), { synthesizeInterrupted: opts.synthesizeInterrupted !== false });
  }
  if (opts.compactionService) seed = boundSeed(seed, opts.compactionService, promptText, attachments);
  const bounded = boundMessagesByTokens(seed, opts.contextTokenBudget);
  seed = bounded.messages;
  if (!seed.length && (promptText || attachments.length)) {
    return { messages: [{ role: 'user', content: promptContent }], truncated: bounded.truncated };
  }
  return { messages: seed, truncated: bounded.truncated };
}

function buildTurnContext({
  mode = 'chat',
  currentMessage = '',
  prompt,
  contextMessages = null,
  persistedMessages = null,
  resumeMessages = null,
  compactionService = null,
  attachmentBlocks = null,
  parentUuid = null,
  currentMessageId = null,
  contextTokenBudget = mode === 'chat' ? DEFAULT_CHAT_CONTEXT_TOKEN_BUDGET : null,
  artifactContext,
  allowUnverifiedClientContext = false,
  synthesizeInterrupted = true,
  projectionRequested = false,
  currentRunId = null,
} = {}) {
  const message = prompt != null ? prompt : currentMessage;
  let providerMessages;
  let artifactSourceMessages = [];
  let truncated = false;
  const clientContext = validateClientContext(contextMessages, {
    parentUuid,
    currentMessageId,
    currentMessage: message,
  });
  if (Array.isArray(contextMessages) && contextMessages.length && !clientContext.valid) {
    clientContextRejected += 1;
    try {
      require('../telemetry').track('memda_client_context_rejected', {
        reason: clientContext.reason || 'invalid',
        count: clientContextRejected,
      });
    } catch (_) {}
  }
  let contextSource = 'persisted';
  if (Array.isArray(resumeMessages) && resumeMessages.length) {
    providerMessages = resumeMessages;
    artifactSourceMessages = resumeMessages;
    contextSource = 'resume';
  } else {
    const hasPersisted = Array.isArray(persistedMessages) && persistedMessages.length > 0;
    const useClientContext = clientContext.valid || (!hasPersisted && allowUnverifiedClientContext && Array.isArray(contextMessages) && contextMessages.length > 0);
    const source = useClientContext ? contextMessages : persistedMessages;
    contextSource = useClientContext ? 'client' : 'persisted';
    artifactSourceMessages = projectBranchMessages(source || [], { parentUuid, currentMessageId, projectionRequested });
    const normalized = normalizeContextList(source || [], message, {
      attachmentBlocks,
      parentUuid,
      currentMessageId,
      projectionRequested,
      compactionService,
      contextTokenBudget,
      synthesizeInterrupted,
      currentRunId,
    });
    providerMessages = normalized.messages;
    truncated = normalized.truncated;
  }
  const resolvedArtifactContext = artifactContext === undefined
    ? require('./artifact-context').buildArtifactContext({ messages: artifactSourceMessages, currentMessage: message })
    : artifactContext;
  const currentTurn = {
    role: 'user',
    content: contentWithAttachmentBlocks(String(message == null ? '' : message), attachmentBlocks),
  };
  const finalMessage = providerMessages[providerMessages.length - 1];
  return {
    mode,
    activePathMessages: providerMessages,
    providerMessages,
    messages: providerMessages,
    currentTurn,
    artifactContext: resolvedArtifactContext,
    branch: {
      parentUuid: parentUuid || null,
      currentMessageId: currentMessageId || null,
      projected: Boolean(parentUuid || projectionRequested),
      source: contextSource,
    },
    validation: {
      clientContext,
      currentTurnCount: providerMessages.filter((item) => isPromptUserMessage(item, String(message == null ? '' : message))).length,
      currentTurnPinned: Boolean(finalMessage && finalMessage.role === 'user'
        && isPromptUserMessage(finalMessage, String(message == null ? '' : message))
        && providerMessages.filter((item) => isPromptUserMessage(item, String(message == null ? '' : message))).length === 1),
      toolPairsIntact: toolPairsAreIntact(providerMessages),
      tokenBudget: Number.isFinite(contextTokenBudget) && contextTokenBudget > 0 ? contextTokenBudget : null,
      estimatedTokens: estimateMessagesTokens(providerMessages),
      truncated,
    },
  };
}

function buildInitialCodingMessages(opts = {}) {
  return buildTurnContext({
    mode: 'coding',
    currentMessage: opts.prompt,
    contextMessages: opts.contextMessages,
    resumeMessages: opts.resumeMessages,
    compactionService: opts.compactionService,
    attachmentBlocks: opts.attachmentBlocks,
    contextTokenBudget: opts.contextTokenBudget,
    parentUuid: opts.parentUuid,
    currentMessageId: opts.currentMessageId,
    projectionRequested: opts.projectionRequested === true,
    currentRunId: opts.currentRunId,
    // Coding context is supplied by the active CTM session projection, not an
    // untrusted browser branch claim. It carries no chat-message UUIDs, so it
    // must retain its paired tool history instead of going through chat's
    // client-identity gate.
    allowUnverifiedClientContext: true,
  }).providerMessages;
}

module.exports = {
  buildTurnContext,
  buildInitialCodingMessages,
  pairToolTrail,
  repairToolPairing,
  boundMessagesByTokens,
  synthesizeInterruptedToolResults,
  projectBranchMessages,
  textOf,
  contentWithAttachmentBlocks,
  getContextValidationStats,
};
