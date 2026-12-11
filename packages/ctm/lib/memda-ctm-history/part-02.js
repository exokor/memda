// @a4-section memda-ctm-history/part-02 -- moved verbatim from ../memda-ctm-history.js (V lines 1106-2188) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let MEMDA_DELTA_CHECKPOINT_VERSION, MEMDA_DELTA_PARENT_LINKS, MEMDA_DELTA_RECENT_MESSAGES,
  MEMDA_IMPORT_LIVENESS_ENABLED, MEMDA_PROVIDER_ATTEMPT_SUPERSEDE, PENDING_ASSISTANT_TEXT_SPILL_BYTES,
  _capCheckpointMessage, _capPendingFoldEntries, _compactMemdaCheckpoint, _memdaFailureDedupeKey,
  _newMemdaParseState, _pushFoldMessage, _pushTurnSegment, _resetTurnSegments, _takeTurnSegments,
  applyMemdaToolEvent, attachDisplayParents, checkpointTextCapBytes, checkpointTextCapEnabled,
  classifyUserProvenance, cloneToolCalls, completedTurnActivityMessage, dedupeToolCallsById,
  immediateAssistantDuplicateIndex, isPartRecordType, isTerminalToolBoundary, memdaNarrationRowsEnabled,
  memdaNarrationSingleSourceEnabled, memdaTextPartContent, mergeMemdaHistories, messageText,
  normalizeMemdaDisplayContent, normalizeToolEvent, normalizeTurnTerminalData, normalizeWhitespace,
  openTurnActivityMessage, runtimeMessageFromEvent, stoppedTurnActivityMessage,
  terminalBoundaryMessageFromEntry, turnTerminalAttachTarget, unwrapCodingNoChangeWrapper;
srv.$mirrors({
  MEMDA_DELTA_CHECKPOINT_VERSION: (v) => { MEMDA_DELTA_CHECKPOINT_VERSION = v; },
  MEMDA_DELTA_PARENT_LINKS: (v) => { MEMDA_DELTA_PARENT_LINKS = v; },
  MEMDA_DELTA_RECENT_MESSAGES: (v) => { MEMDA_DELTA_RECENT_MESSAGES = v; },
  MEMDA_IMPORT_LIVENESS_ENABLED: (v) => { MEMDA_IMPORT_LIVENESS_ENABLED = v; },
  MEMDA_PROVIDER_ATTEMPT_SUPERSEDE: (v) => { MEMDA_PROVIDER_ATTEMPT_SUPERSEDE = v; },
  PENDING_ASSISTANT_TEXT_SPILL_BYTES: (v) => { PENDING_ASSISTANT_TEXT_SPILL_BYTES = v; },
  _capCheckpointMessage: (v) => { _capCheckpointMessage = v; },
  _capPendingFoldEntries: (v) => { _capPendingFoldEntries = v; },
  _compactMemdaCheckpoint: (v) => { _compactMemdaCheckpoint = v; },
  _memdaFailureDedupeKey: (v) => { _memdaFailureDedupeKey = v; },
  _newMemdaParseState: (v) => { _newMemdaParseState = v; }, _pushFoldMessage: (v) => { _pushFoldMessage = v; },
  _pushTurnSegment: (v) => { _pushTurnSegment = v; }, _resetTurnSegments: (v) => { _resetTurnSegments = v; },
  _takeTurnSegments: (v) => { _takeTurnSegments = v; },
  applyMemdaToolEvent: (v) => { applyMemdaToolEvent = v; },
  attachDisplayParents: (v) => { attachDisplayParents = v; },
  checkpointTextCapBytes: (v) => { checkpointTextCapBytes = v; },
  checkpointTextCapEnabled: (v) => { checkpointTextCapEnabled = v; },
  classifyUserProvenance: (v) => { classifyUserProvenance = v; },
  cloneToolCalls: (v) => { cloneToolCalls = v; },
  completedTurnActivityMessage: (v) => { completedTurnActivityMessage = v; },
  dedupeToolCallsById: (v) => { dedupeToolCallsById = v; },
  immediateAssistantDuplicateIndex: (v) => { immediateAssistantDuplicateIndex = v; },
  isPartRecordType: (v) => { isPartRecordType = v; },
  isTerminalToolBoundary: (v) => { isTerminalToolBoundary = v; },
  memdaNarrationRowsEnabled: (v) => { memdaNarrationRowsEnabled = v; },
  memdaNarrationSingleSourceEnabled: (v) => { memdaNarrationSingleSourceEnabled = v; },
  memdaTextPartContent: (v) => { memdaTextPartContent = v; },
  mergeMemdaHistories: (v) => { mergeMemdaHistories = v; }, messageText: (v) => { messageText = v; },
  normalizeMemdaDisplayContent: (v) => { normalizeMemdaDisplayContent = v; },
  normalizeToolEvent: (v) => { normalizeToolEvent = v; },
  normalizeTurnTerminalData: (v) => { normalizeTurnTerminalData = v; },
  normalizeWhitespace: (v) => { normalizeWhitespace = v; },
  openTurnActivityMessage: (v) => { openTurnActivityMessage = v; },
  runtimeMessageFromEvent: (v) => { runtimeMessageFromEvent = v; },
  stoppedTurnActivityMessage: (v) => { stoppedTurnActivityMessage = v; },
  terminalBoundaryMessageFromEntry: (v) => { terminalBoundaryMessageFromEntry = v; },
  turnTerminalAttachTarget: (v) => { turnTerminalAttachTarget = v; },
  unwrapCodingNoChangeWrapper: (v) => { unwrapCodingNoChangeWrapper = v; },
});
// @a4-prelude-end

function _memdaPushCompletedTurnActivity(ctx, toolCalls, sawThinking, timestamp, key, segmentOptions) {
  const owner = ctx.openTurnPromptUuid || '';
  if (memdaNarrationSingleSourceEnabled() && owner && ctx.completedActivityOwners?.has(owner)) {
    _takeTurnSegments(ctx, { ...(segmentOptions || {}), excludeNarration: true });
    return false;
  }
  const activity = completedTurnActivityMessage(
    toolCalls,
    sawThinking,
    timestamp,
    `${key || 'turn'}-${ctx.syntheticActivityOrdinal++}`,
    _takeTurnSegments(ctx, segmentOptions),
    owner,
    ctx.pendingProviderAttempts
  );
  if (!activity) return false;
  _pushFoldMessage(ctx, activity);
  if (memdaNarrationSingleSourceEnabled() && owner) ctx.completedActivityOwners.add(owner);
  return true;
}

function _memdaPushStoppedTurnActivity(ctx, toolCalls, sawThinking, timestamp, key, reason, terminal = null) {
  const activity = stoppedTurnActivityMessage(
    toolCalls,
    sawThinking,
    timestamp,
    `${key || 'turn'}-${ctx.syntheticActivityOrdinal++}`,
    reason,
    _takeTurnSegments(ctx, { excludeNarration: memdaNarrationSingleSourceEnabled() }),
    ctx.openTurnPromptUuid || '',
    terminal,
    ctx.pendingProviderAttempts
  );
  if (!activity) return false;
  _pushFoldMessage(ctx, activity);
  return true;
}

// Attach the normalized turn_terminal record onto whichever message the
// fold most recently produced for the turn it closes (activity card, boundary
// message, or plain assistant/user text — whatever the durable projection actually
// rendered). Falls back to a no-op if the fold hasn't produced anything yet.
function _attachMemdaTurnTerminal(ctx, terminal) {
  const target = turnTerminalAttachTarget(ctx.messages, terminal); if (!target) return false;
  target.metadata = target.metadata && typeof target.metadata === 'object' ? target.metadata : {};
  target.metadata.terminal = terminal;
  return true;
}

function _memdaFlushPendingAssistantText(ctx, options = {}) {
  const content = normalizeMemdaDisplayContent(ctx.pendingAssistantText);
  if (!content) {
    ctx.pendingAssistantUuid = '';
    ctx.pendingAssistantParent = null;
    ctx.pendingAssistantMessageId = '';
    return false;
  }
  const closesTurn = options.boundary !== 'step'
    && !(memdaNarrationSingleSourceEnabled() && options.boundary === 'assistant-final');
  const assistantToolCalls = closesTurn ? cloneToolCalls(ctx.pendingToolCalls) : [];
  const assistantMessage = {
    role: 'assistant',
    content,
    timestamp: ctx.pendingAssistantTimestamp || ctx.openTurnActivityTimestamp || 0,
    toolCalls: assistantToolCalls,
    uuid: ctx.pendingAssistantUuid || undefined,
    // Legacy narration parts were sometimes written without parentUuid. The
    // fold still owns an exact open-turn prompt UUID, so preserve that durable
    // edge when the narration is flushed as a partial assistant bubble.
    parentUuid: ctx.pendingAssistantParent != null
      ? ctx.pendingAssistantParent
      : (ctx.openTurnPromptUuid || undefined),
    metadata: {
      source: 'memda-text-part',
      messageId: ctx.pendingAssistantMessageId || '',
      partial: options.partial !== false,
      boundary: options.boundary || '',
    },
  };
  if (closesTurn && _memdaPushCompletedTurnActivity(
    ctx,
    assistantToolCalls,
    ctx.openTurnSawThinking,
    assistantMessage.timestamp,
    ctx.pendingAssistantUuid || assistantMessage.timestamp || 'text',
    // Durable narration rows are the visible transcript; the same ordered
    // segments remain available inside the collapsed activity timeline.
    { excludeNarration: memdaNarrationSingleSourceEnabled() }
  )) {
    assistantMessage.metadata.activityLogged = true;
  }
  _pushFoldMessage(ctx, assistantMessage);
  ctx.pendingAssistantText = '';
  ctx.pendingAssistantTimestamp = '';
  ctx.pendingAssistantUuid = '';
  ctx.pendingAssistantParent = null;
  ctx.pendingAssistantMessageId = '';
  if (!closesTurn) return true;
  ctx.pendingToolCalls = [];
  ctx.openTurnSawThinking = false;
  ctx.openTurnActivityTimestamp = '';
  ctx.openTurnHasUser = false;
  ctx.openTurnPromptUuid = '';
  ctx.pendingProviderAttempts = [];
  _resetTurnSegments(ctx);
  return true;
}

function _compactionOperationId(data = {}, entry = {}) {
  return String(data.operationId || data.operation_id || data.compactionId || data.compaction_id
    || (data.generation != null ? `generation-${data.generation}` : '')
    || entry.uuid || entry.timestamp || 'compaction').trim();
}

function _normalizeCompactionBoundaryMeta(data = {}, entry = {}) {
  const operationId = _compactionOperationId(data, entry);
  const sourceGeneration = Math.max(0, Number(data.source_generation || data.sourceGeneration || 0));
  const generation = Math.max(sourceGeneration + 1, Number(data.generation || data.replacementGeneration || data.replacement_generation || sourceGeneration + 1));
  const before = Math.max(0, Number(data.tokens_before || data.tokensBefore || data.preTokens || 0));
  const after = Math.max(0, Number(data.tokens_after || data.tokensAfter || data.postTokens || 0));
  const mode = String(data.mode || data.compaction_mode || data.summaryMode || data.summary_mode || '');
  const trigger = String(data.trigger || data.reason || '');
  return {
    v: 1,
    kind: 'compact_boundary',
    status: String(data.status || (data.code ? 'failed' : 'completed')),
    operationId,
    trigger,
    reason: String(data.reason || trigger),
    mode,
    sourceGeneration,
    generation,
    compactionGeneration: generation,
    preTokens: before,
    postTokens: after,
    tokensBefore: before,
    tokensAfter: after,
    sourceSnapshotId: String(data.source_snapshot_id || data.sourceSnapshotId || ''),
    sourceHash: String(data.source_hash || data.sourceHash || ''),
    code: String(data.code || ''),
    summary: String(data.summary || ''),
  };
}

function _compactionBoundaryContent(meta = {}) {
  const parts = [];
  if (meta.status && meta.status !== 'completed') parts.push(meta.status);
  if (meta.trigger) parts.push(meta.trigger);
  if (meta.mode) parts.push(meta.mode);
  if (meta.sourceGeneration || meta.generation) parts.push(`gen ${meta.sourceGeneration || 0} → ${meta.generation || 0}`);
  if (meta.preTokens || meta.postTokens) {
    const before = Number(meta.preTokens || 0).toLocaleString();
    const after = Number(meta.postTokens || 0).toLocaleString();
    parts.push(meta.postTokens ? `${before} → ${after} tokens` : `${before} tokens`);
  }
  return 'Context compacted' + (parts.length ? ' · ' + parts.join(' · ') : '');
}

function _upsertCompactionBoundaryMessage(ctx, entry, data) {
  const meta = _normalizeCompactionBoundaryMeta(data, entry);
  const operationId = meta.operationId;
  const existingIdx = ctx.compactionRowsByOperationId?.get(operationId);
  const baseMessage = {
    role: 'system',
    content: _compactionBoundaryContent(meta),
    timestamp: entry.timestamp || data.timestamp || 0,
    uuid: `memda-compaction-${operationId}`,
    parentUuid: entry.parentUuid != null ? entry.parentUuid : undefined,
    metadata: {
      source: 'memda-compaction-boundary',
      compactBoundary: true,
      ...meta,
    },
  };
  if (existingIdx != null && ctx.messages[existingIdx]) {
    const previous = ctx.messages[existingIdx];
    ctx.messages[existingIdx] = {
      ...previous,
      ...baseMessage,
      timestamp: previous.timestamp || baseMessage.timestamp,
      parentUuid: previous.parentUuid != null ? previous.parentUuid : baseMessage.parentUuid,
      metadata: {
        ...(previous.metadata || {}),
        ...baseMessage.metadata,
      },
    };
    return;
  }
  _pushFoldMessage(ctx, baseMessage);
  if (ctx.compactionRowsByOperationId) ctx.compactionRowsByOperationId.set(operationId, ctx.messages.length - 1);
}

function _expirePendingPermissionCards(ctx, source = 'newer-turn') {
  for (const card of ctx.permissionCards.values()) {
    const permission = card && card.metadata && card.metadata.permission;
    if (!permission || permission.status !== 'pending') continue;
    permission.status = 'expired';
    permission.decision = '';
    permission.source = source;
  }
}

function _memdaFoldLine(ctx, line) {
  if (!line.trim()) return;
  let entry;
  try { entry = JSON.parse(line); } catch { return; }
  if (entry && entry.timestamp) ctx.lastEventTimestamp = entry.timestamp;
  if (entry && entry.uuid) ctx.parentByUuid[entry.uuid] = (entry.parentUuid != null ? entry.parentUuid : null);
  if (ctx.latestEmbeddedCompaction && entry && entry.uuid) {
    ctx.embeddedCompactionAfterUuids.add(entry.uuid);
  }
  if (entry.type === 'session_meta') {
    ctx.sessionMeta = {
      ...(ctx.sessionMeta || {}),
      sessionId: String(entry.sessionId || ctx.sessionMeta?.sessionId || ''),
      chatSessionId: String(entry.chatSessionId || ctx.sessionMeta?.chatSessionId || ''),
      cwd: String(entry.cwd || ctx.sessionMeta?.cwd || ''),
      label: String(entry.label || ctx.sessionMeta?.label || ''),
      modelId: String(entry.modelId || ctx.sessionMeta?.modelId || ''),
      modelProvider: String(entry.modelProvider || ctx.sessionMeta?.modelProvider || ''),
    };
    return;
  }
  if (entry.type === 'user') {
    _expirePendingPermissionCards(ctx);
    const flushedText = _memdaFlushPendingAssistantText(ctx, { boundary: 'next-user' });
    if (!flushedText && ctx.openTurnHasUser) {
      _memdaPushCompletedTurnActivity(
        ctx,
        ctx.pendingToolCalls,
        ctx.openTurnSawThinking,
        entry.timestamp || ctx.openTurnActivityTimestamp || 0,
        entry.uuid || entry.timestamp || 'next-user',
        { excludeNarration: memdaNarrationSingleSourceEnabled() },
      );
    }
    ctx.pendingToolCalls = [];
    _resetTurnSegments(ctx);
    ctx.openTurnSawThinking = false;
    ctx.openTurnActivityTimestamp = entry.timestamp || 0;
    ctx.openTurnHasUser = true;
    ctx.openTurnPromptUuid = entry.uuid || '';
    ctx.pendingProviderAttempts = [];
    const userText = messageText(entry);
    const userMessage = {
      role: 'user',
      content: userText,
      // Conversation-view: provenance is decided ONCE, here, where
      // the Memda transcript entry becomes a message -- downstream admission
      // refuses an unstamped user row, and no reader may re-derive it from text.
      provenance: classifyUserProvenance({
        provider: 'memda',
        text: typeof userText === 'string' ? userText : '',
      }).provenance,
      timestamp: entry.timestamp || 0,
      uuid: entry.uuid || undefined,
      parentUuid: entry.parentUuid != null ? entry.parentUuid : undefined,
    };
    if (entry.branchEdit === true || entry.forkedFromMessageId || entry.branchId) {
      userMessage.metadata = {
        branchEdit: entry.branchEdit === true,
        forkedFromMessageId: String(entry.forkedFromMessageId || ''),
        branchId: String(entry.branchId || ''),
      };
    }
    if (entry.attachments) {
      try {
        userMessage.attachments = typeof entry.attachments === 'string'
          ? JSON.parse(entry.attachments)
          : JSON.parse(JSON.stringify(entry.attachments));
      } catch {
        userMessage.attachments = entry.attachments;
      }
    }
    _pushFoldMessage(ctx, userMessage);
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'compaction') {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    if (Array.isArray(data.messages) && data.messages.length) {
      ctx.latestEmbeddedCompaction = data;
      ctx.embeddedCompactionAfterUuids = new Set();
    }
    _upsertCompactionBoundaryMessage(ctx, entry, data);
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'context_snapshot') {
    const snapshot = entry.data && typeof entry.data === 'object' ? entry.data : {};
    _pushFoldMessage(ctx, {
      role: 'system',
      content: 'Model context snapshot · ' + String(snapshot.snapshotId || 'recorded'),
      timestamp: entry.timestamp || snapshot.createdAt || 0,
      uuid: entry.uuid || ('memda-context-' + String(snapshot.snapshotId || entry.timestamp || 'snapshot')),
      parentUuid: entry.parentUuid != null ? entry.parentUuid : undefined,
      metadata: {
        source: 'memda-context-snapshot',
        contextSnapshot: snapshot,
      },
    });
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'provider_attempt_error') {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    const providerError = data.providerError && typeof data.providerError === 'object'
      ? _cloneJson(data.providerError, {})
      : null;
    const messageId = String(data.messageId || '');
    const attemptMessage = String(data.message || providerError?.userMessage || data.rawError || 'Provider attempt failed');
    // One failure, one row. The attempt part and the later finalize
    // terminal part (and, when interleaved, a `task_failed` runtime event)
    // persist the SAME failure keyed on (turnId, message-hash). If a row for
    // this exact failure already exists — e.g. a `task_failed` event landed
    // between the attempt write and this fold pass — this evidence is already
    // represented; do not push a second user-facing row for it.
    const failureDedupeKey = String(data.dedupeKey || '')
      || _memdaFailureDedupeKey(String(data.turnId || ''), attemptMessage);
    if (failureDedupeKey && ctx.memdaFailureIndexByKey.has(failureDedupeKey)) return;
    if (!MEMDA_PROVIDER_ATTEMPT_SUPERSEDE) {
      _pushFoldMessage(ctx, {
        role: 'system',
        content: `[Memda error] ${attemptMessage}`,
        timestamp: entry.timestamp || data.timestamp || 0,
        uuid: entry.uuid || `memda-provider-attempt-${messageId || entry.timestamp || ctx.messages.length}`,
        metadata: { source: 'memda-provider-attempt-error', providerError },
      });
      if (failureDedupeKey) ctx.memdaFailureIndexByKey.set(failureDedupeKey, ctx.messages.length - 1);
      return;
    }
    if (messageId && ctx.pendingProviderAttempts.some((attempt) => attempt.messageId === messageId)) return;
    ctx.pendingProviderAttempts.push({
      attempt: Math.max(1, Number(data.attempt || ctx.pendingProviderAttempts.length + 1)),
      message: String(data.message || providerError?.userMessage || data.rawError || 'Provider attempt failed'),
      rawError: String(data.rawError || providerError?.rawMessage || ''),
      providerError,
      messageId,
      turnId: String(data.turnId || ctx.openTurnPromptUuid || ''),
      timestamp: entry.timestamp || data.timestamp || 0,
    });
    ctx.openTurnActivityTimestamp = entry.timestamp || ctx.openTurnActivityTimestamp;
    return;
  }
  // The single truthful terminal record. Additive:
  // a legacy cancelled/error part is still written unchanged for compat (server.js),
  // so most of the time this arrives right AFTER one of those has already closed the
  // turn and pushed its message — carry the richer {status,reason,source,message,
  // providerError} record onto that message instead of leaving the old two-bucket
  // summary as the only signal. When nothing closed the turn yet (watchdog / boot
  // sweep detected a silently-dead turn with no preceding legacy part), close it here
  // the same way a cancelled/error part would.
  if (isPartRecordType(entry.type) && entry.partType === 'turn_terminal') {
    const terminal = normalizeTurnTerminalData(entry.data && typeof entry.data === 'object' ? entry.data : {});
    if (!ctx.openTurnHasUser) {
      _attachMemdaTurnTerminal(ctx, terminal);
      return;
    }
    if (terminal.status === 'completed') {
      // A completed turn closes through its natural assistant boundary below —
      // consuming the tool trail here would strip the completed-activity card
      // (and a "stopped" card for a successful turn would be a lie).
      return;
    }
    const flushedText = _memdaFlushPendingAssistantText(ctx, { boundary: 'turn_terminal' });
    if (!flushedText) {
      _memdaPushStoppedTurnActivity(
        ctx,
        ctx.pendingToolCalls,
        ctx.openTurnSawThinking,
        entry.timestamp || ctx.openTurnActivityTimestamp || 0,
        entry.uuid || entry.timestamp || 'turn-terminal',
        terminal.status === 'failed' || terminal.status === 'interrupted_infra' ? 'error' : (terminal.status === 'blocked' ? 'blocked' : 'cancelled'),
        terminal
      );
    } else {
      _attachMemdaTurnTerminal(ctx, terminal);
    }
    ctx.pendingToolCalls = [];
    _resetTurnSegments(ctx);
    ctx.openTurnSawThinking = false;
    ctx.openTurnActivityTimestamp = '';
    ctx.openTurnHasUser = false;
    ctx.openTurnPromptUuid = '';
    ctx.pendingProviderAttempts = [];
    return;
  }
  if (isTerminalToolBoundary(entry)) {
    const boundaryType = isPartRecordType(entry.type) ? entry.partType : entry.type;
    const flushedText = _memdaFlushPendingAssistantText(ctx, { boundary: boundaryType });
    if (!flushedText) {
      _memdaPushStoppedTurnActivity(
        ctx,
        ctx.pendingToolCalls,
        ctx.openTurnSawThinking,
        entry.timestamp || ctx.openTurnActivityTimestamp || 0,
        entry.uuid || entry.timestamp || boundaryType || 'stopped',
        boundaryType
      );
    }
    const boundaryMessage = terminalBoundaryMessageFromEntry(entry); // Reset moved below the push so openTurnPromptUuid still resolves this row's turnId
    if (boundaryMessage) {
      // One failure, one row. This terminal boundary carries the
      // classified, richer copy of a failure that may already have a row
      // (an attempt-evidence part written under the legacy non-supersede
      // path, or a `task_failed` runtime event that landed first because it
      // is interleaved rather than adjacent). Collapse onto that existing
      // row in place instead of pushing a second one for the same failure.
      const boundaryData = entry.data && typeof entry.data === 'object' ? entry.data : {};
      const boundaryFailureKey = String(boundaryData.dedupeKey || '')
        || _memdaFailureDedupeKey(String(boundaryData.turnId || ''), String(boundaryData.message || boundaryData.error || ''));
      const existingIdx = boundaryFailureKey ? ctx.memdaFailureIndexByKey.get(boundaryFailureKey) : undefined;
      if (boundaryFailureKey && existingIdx != null && ctx.messages[existingIdx]) {
        ctx.messages[existingIdx] = {
          ...ctx.messages[existingIdx],
          ...boundaryMessage,
          timestamp: ctx.messages[existingIdx].timestamp || boundaryMessage.timestamp,
        };
      } else {
        _pushFoldMessage(ctx, boundaryMessage);
        if (boundaryFailureKey) ctx.memdaFailureIndexByKey.set(boundaryFailureKey, ctx.messages.length - 1);
      }
    }
    ctx.pendingToolCalls = [];
    _resetTurnSegments(ctx);
    ctx.openTurnSawThinking = false;
    ctx.openTurnActivityTimestamp = '';
    ctx.openTurnHasUser = false;
    ctx.openTurnPromptUuid = '';
    ctx.pendingProviderAttempts = [];
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'thinking') {
    ctx.openTurnSawThinking = true;
    ctx.openTurnActivityTimestamp = entry.timestamp || ctx.openTurnActivityTimestamp;
    return;
  }
  // Model reasoning surfaced by the provider (zai/deepseek/moonshot/ollama emit
  // reasoning_delta → memda records partType:'reasoning'). Preserved as an
  // ordered segment so the activity panel shows a collapsed "Thought" row in
  // place, instead of discarding the text (only a generic spinner survived).
  if (isPartRecordType(entry.type) && entry.partType === 'reasoning') {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    // RAW text into the segment (deltas coalesce; _takeTurnSegments normalizes once).
    const reasoningText = String(data.text != null ? data.text : (data.content != null ? data.content : ''));
    if (reasoningText || data.visibility === 'redacted' || data.redacted === true) {
      if (normalizeMemdaDisplayContent(reasoningText)) ctx.openTurnSawThinking = true;
      _pushTurnSegment(ctx, {
        kind: 'reasoning',
        text: reasoningText,
        timestamp: entry.timestamp || '',
        messageId: data.messageId || '',
        sectionId: data.sectionId || data.partId || '',
        availability: data.availability || 'unknown',
        visibility: data.visibility || (data.redacted === true ? 'redacted' : 'unknown'),
        evidence: data.evidence || '',
        redacted: data.redacted === true || data.visibility === 'redacted',
      });
    }
    ctx.openTurnActivityTimestamp = entry.timestamp || ctx.openTurnActivityTimestamp;
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'reasoning_state') {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    _pushTurnSegment(ctx, {
      kind: 'reasoning_state',
      text: '',
      timestamp: entry.timestamp || '',
      messageId: data.messageId || '',
      sectionId: data.sectionId || '',
      availability: data.availability || 'unknown',
      visibility: data.visibility || 'unknown',
      evidence: data.evidence || '',
      redacted: data.redacted === true || data.visibility === 'redacted',
    });
    if (data.visibility === 'raw' || data.visibility === 'summary') ctx.openTurnSawThinking = true;
    ctx.openTurnActivityTimestamp = entry.timestamp || ctx.openTurnActivityTimestamp;
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'permission_request') {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    const permId = String(data.permId || '');
    if (permId && !ctx.permissionCards.has(permId)) {
      const input = data.input && typeof data.input === 'object' ? data.input : {};
      const intent = data.intent && typeof data.intent === 'object' ? _cloneJson(data.intent, {}) : null;
      const approvalOptions = Array.isArray(intent?.approvalOptions)
        ? intent.approvalOptions.slice()
        : (Array.isArray(data.approvalOptions)
          ? data.approvalOptions.slice()
          : (Array.isArray(data.approval_options) ? data.approval_options.slice() : []));
      const tool = data.tool || '';
      const command = data.command || input.command || '';
      const args = Array.isArray(input.args) ? input.args.map((a) => String(a)) : [];
      const permission = {
        permId,
        permissionContextId: String(data.permissionContextId || data.permission_context_id || ''),
        toolCallId: String(data.toolCallId || data.tool_call_id || ''),
        turnId: String(data.turnId || data.turn_id || ctx.openTurnPromptUuid || ''),
        requestUuid: String(entry.uuid || ''),
        tool,
        command,
        args,
        reason: data.reason || 'Requires approval',
        schemaVersion: Number(data.schemaVersion || data.schema_version || 1),
        intent,
        approvalOptions,
        decisionId: String(data.decisionId || data.decision_id || ''),
        planHash: String(data.planHash || data.plan_hash || ''),
        parserRevision: String(data.parserRevision || data.parser_revision || ''),
        degraded: Boolean(data.degraded),
        degradedReason: String(data.degradedReason || data.degraded_reason || ''),
        status: 'pending',
        decision: '',
      };
      const permMessage = {
        role: 'assistant',
        content: `Permission required: ${tool || 'tool'}${command ? ` — ${command}` : ''}`,
        timestamp: entry.timestamp || 0,
        uuid: entry.uuid || undefined,
        parentUuid: entry.parentUuid != null ? entry.parentUuid : undefined,
        metadata: { permission },
      };
      ctx.permissionCards.set(permId, permMessage);
      _pushFoldMessage(ctx, permMessage);
    }
    ctx.openTurnActivityTimestamp = entry.timestamp || ctx.openTurnActivityTimestamp;
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'permission_resolved') {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    const permId = String(data.permId || '');
    const card = permId ? ctx.permissionCards.get(permId) : null;
    if (card && card.metadata && card.metadata.permission) {
      card.metadata.permission.status = 'resolved';
      card.metadata.permission.decision = data.decision || 'allow';
      card.metadata.permission.source = data.source || '';
    }
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'coding_summary') {
    // Buffer it — the assistant entry it belongs to is written NEXT. Stored under
    // metadata.codingSummary (not a top-level field) so it survives the durable DB
    // row store, which persists `metadata` but not arbitrary message fields
    // (db._messageRowMeta).
    ctx.pendingCodingSummary = entry.data && typeof entry.data === 'object' ? entry.data : {};
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'external_action_audit') {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    const text = String(data.text || '').trim();
    if (!text) return;
    _pushFoldMessage(ctx, {
      role: 'system',
      content: text,
      timestamp: entry.timestamp || 0,
      uuid: entry.uuid || undefined,
      parentUuid: entry.parentUuid != null ? entry.parentUuid : undefined,
      metadata: {
        source: 'external-action-audit',
        externalActionLedger: data.ledger && typeof data.ledger === 'object' ? data.ledger : { actions: [] },
      },
    });
    return;
  }
  if (isPartRecordType(entry.type) && entry.partType === 'text') {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    const messageId = String(data.messageId || '');
    if (memdaNarrationRowsEnabled()
        && ctx.pendingAssistantText
        && messageId
        && ctx.pendingAssistantMessageId
        && messageId !== ctx.pendingAssistantMessageId) {
      _memdaFlushPendingAssistantText(ctx, { boundary: 'step' });
    }
    const rawText = String(data.text != null ? data.text : (data.content != null ? data.content : (entry.text != null ? entry.text : '')));
    const textPart = memdaTextPartContent(entry);
    if (!textPart && !rawText) return;
    if (rawText) {
      if (!ctx.pendingAssistantUuid && entry.uuid) {
        ctx.pendingAssistantUuid = entry.uuid;
        ctx.pendingAssistantParent = entry.parentUuid != null ? entry.parentUuid : null;
      }
      ctx.pendingAssistantText = ctx.pendingAssistantText
        ? `${ctx.pendingAssistantText}${rawText}`
        : rawText;
      ctx.pendingAssistantTimestamp = entry.timestamp || ctx.pendingAssistantTimestamp || ctx.openTurnActivityTimestamp;
      ctx.pendingAssistantMessageId = messageId || ctx.pendingAssistantMessageId;
      ctx.openTurnActivityTimestamp = entry.timestamp || ctx.openTurnActivityTimestamp;
    }
    // RAW text into the segment (a whitespace-only delta still separates words
    // when coalescing; _takeTurnSegments normalizes once at attach time).
    _pushTurnSegment(ctx, {
      kind: 'narration',
      text: rawText,
      timestamp: entry.timestamp || '',
      messageId: data.messageId || '',
    });
    // Bound the open-turn text accumulator by construction — see
    // PENDING_ASSISTANT_TEXT_SPILL_BYTES above. Spilling mid-turn ('step' boundary) commits the
    // text accumulated so far as a durable partial-assistant row and resets pendingAssistantText,
    // so a turn that never closes still produces a checkpoint bounded by a constant (this
    // threshold) rather than growing without limit across chunks.
    if (MEMDA_IMPORT_LIVENESS_ENABLED
        && ctx.pendingAssistantText
        && ctx.pendingAssistantText.length > PENDING_ASSISTANT_TEXT_SPILL_BYTES) {
      _memdaFlushPendingAssistantText(ctx, { boundary: 'step' });
    }
    return;
  }
  const toolEvent = normalizeToolEvent(entry);
  if (toolEvent) {
    if (memdaNarrationRowsEnabled() && ctx.pendingAssistantText) {
      _memdaFlushPendingAssistantText(ctx, { boundary: 'step' });
    }
    const beforeCount = ctx.pendingToolCalls.length;
    applyMemdaToolEvent(ctx.pendingToolCalls, toolEvent);
    if (ctx.pendingToolCalls.length > beforeCount) {
      const added = ctx.pendingToolCalls[ctx.pendingToolCalls.length - 1];
      _pushTurnSegment(ctx, {
        kind: 'tool',
        toolCallId: added.id || '',
        timestamp: entry.timestamp || '',
      });
    }
    ctx.openTurnActivityTimestamp = entry.timestamp || ctx.openTurnActivityTimestamp;
    return;
  }
  const runtimeMessage = runtimeMessageFromEvent(entry, ctx);
  if (runtimeMessage) {
    if (memdaNarrationRowsEnabled() && ctx.pendingAssistantText) {
      _memdaFlushPendingAssistantText(ctx, { boundary: 'step' });
    }
    const previous = ctx.messages[ctx.messages.length - 1];
    if (previous
        && previous.role === 'system'
        && previous.runtimeDiagnostic
        && previous.content === runtimeMessage.content) {
      ctx.messages[ctx.messages.length - 1] = {
        ...previous,
        timestamp: previous.timestamp || runtimeMessage.timestamp,
        metadata: {
        ...(previous.metadata || {}),
        repeatCount: Number(previous.metadata?.repeatCount || 1) + 1,
        },
      };
      return;
    }
    // One failure, one row. A run-level `task_failed` event carries a
    // failureDedupeKey (turnId + message-hash) shared with the provider
    // attempt-evidence part and the finalize terminal part. Collapse onto
    // whichever of those already has a row for this exact failure, in place,
    // rather than adding a second row — this is the case the old adjacency-
    // only check missed: the events do not land next to each other.
    const runtimeFailureKey = runtimeMessage.metadata?.failureDedupeKey || '';
    const existingFailureIdx = runtimeFailureKey ? ctx.memdaFailureIndexByKey.get(runtimeFailureKey) : undefined;
    if (runtimeFailureKey && existingFailureIdx != null && ctx.messages[existingFailureIdx]) {
      ctx.messages[existingFailureIdx] = {
        ...ctx.messages[existingFailureIdx],
        timestamp: ctx.messages[existingFailureIdx].timestamp || runtimeMessage.timestamp,
      };
      return;
    }
    _pushFoldMessage(ctx, runtimeMessage);
    if (runtimeFailureKey) ctx.memdaFailureIndexByKey.set(runtimeFailureKey, ctx.messages.length - 1);
    return;
  }
  if (entry.type === 'assistant') {
    _expirePendingPermissionCards(ctx);
    if (memdaNarrationRowsEnabled()) {
      _memdaFlushPendingAssistantText(ctx, { boundary: 'assistant-final' });
    } else {
      ctx.pendingAssistantText = '';
      ctx.pendingAssistantTimestamp = '';
      ctx.pendingAssistantMessageId = '';
    }
    const displayContent = normalizeMemdaDisplayContent(messageText(entry));
    const unwrappedContent = unwrapCodingNoChangeWrapper(displayContent);
    if (unwrappedContent === '') {
      ctx.pendingToolCalls = [];
      _resetTurnSegments(ctx);
      ctx.openTurnSawThinking = false;
      ctx.openTurnActivityTimestamp = '';
      ctx.openTurnHasUser = false;
      ctx.openTurnPromptUuid = '';
      ctx.pendingProviderAttempts = [];
      return;
    }
    const candidateContent = unwrappedContent || displayContent;
    // A failed turn records its error several times: one or more system
    // '[Memda error] ...' boundary parts (initial failure + retry), then a
    // retry returning the SAME classified error as a normal assistant
    // reply. Keep the richer assistant copy only.
    while (ctx.messages.length) {
      const lastMessage = ctx.messages[ctx.messages.length - 1];
      if (!(lastMessage
          && lastMessage.role === 'system'
          && typeof lastMessage.content === 'string'
          && lastMessage.content.startsWith('[Memda error]')
          && normalizeWhitespace(lastMessage.content.slice('[Memda error]'.length)) === normalizeWhitespace(candidateContent))) {
        break;
      }
      ctx.messages.pop();
    }
    const duplicateIndex = immediateAssistantDuplicateIndex(ctx.messages, candidateContent, entry.timestamp || 0);
    if (duplicateIndex >= 0 && ctx.messages[duplicateIndex]?.metadata?.source === 'memda-text-part') {
      ctx.messages.splice(duplicateIndex, 1);
    } else if (duplicateIndex >= 0) {
      ctx.pendingToolCalls = [];
      _resetTurnSegments(ctx);
      ctx.openTurnSawThinking = false;
      ctx.openTurnActivityTimestamp = '';
      ctx.openTurnHasUser = false;
      ctx.openTurnPromptUuid = '';
      ctx.pendingProviderAttempts = [];
      return;
    }
    const assistantMessage = {
      role: 'assistant',
      content: candidateContent,
      model: entry.message?.model || entry.model || entry.modelId || '',
      latency_ms: entry.latencyMs || entry.latency_ms || 0,
      timestamp: entry.timestamp || 0,
      uuid: entry.uuid || undefined,
      parentUuid: entry.parentUuid != null ? entry.parentUuid : undefined,
      toolCalls: dedupeToolCallsById(Array.isArray(entry.toolCalls) ? cloneToolCalls(entry.toolCalls) : cloneToolCalls(ctx.pendingToolCalls)),
    };
    if (_memdaPushCompletedTurnActivity(
      ctx,
      assistantMessage.toolCalls,
      ctx.openTurnSawThinking,
      assistantMessage.timestamp,
      entry.uuid || entry.timestamp || 'assistant',
      // The final tool-free narration is (part of) this final answer — don't
      // replay it at the bottom of the activity panel.
      memdaNarrationSingleSourceEnabled()
        ? { excludeNarration: true }
        : { dropTrailingNarrationWithin: candidateContent }
    )) {
      assistantMessage.metadata = Object.assign({}, assistantMessage.metadata, { activityLogged: true });
    }
    if (ctx.pendingCodingSummary) {
      assistantMessage.metadata = Object.assign({}, assistantMessage.metadata, { codingSummary: ctx.pendingCodingSummary });
      ctx.pendingCodingSummary = null;
    }
    _pushFoldMessage(ctx, assistantMessage);
    ctx.pendingToolCalls = [];
    _resetTurnSegments(ctx);
    ctx.openTurnSawThinking = false;
    ctx.openTurnActivityTimestamp = '';
    ctx.openTurnHasUser = false;
    ctx.openTurnPromptUuid = '';
    ctx.pendingProviderAttempts = [];
  }
}

// EOF-dependent finishing passes, run on a COPY of the fold state so the resumable
// state stays pure. A JSON-complete unterminated trailing line (valid record, writer
// hasn't flushed the newline yet) folds into the LOCAL copy — matching what the
// one-shot whole-file parse (whose split() yields that trailing segment) produces at
// this exact byte length — without consuming it from the durable cursor.
function _memdaFinishHistory(state) {
  const ctx = {
    ...state,
    messages: state.messages.slice(),
    permissionCards: new Map(state.permissionCards),
    // Deep-copy the open turn's segments: folding the trailing partial line can
    // COALESCE into the last segment object (text append) — never mutate a
    // segment owned by the resumable state.
    pendingTurnSegments: (state.pendingTurnSegments || []).map((segment) => ({ ...segment })),
    completedActivityOwners: new Set(state.completedActivityOwners || []),
    compactionRowsByOperationId: new Map(state.compactionRowsByOperationId || []),
  };
  const trailing = ctx.partialTail && ctx.partialTail.length ? ctx.partialTail.toString('utf8') : '';
  if (trailing.trim()) _memdaFoldLine(ctx, trailing);
  _memdaFlushPendingAssistantText(ctx, { boundary: 'eof' });
  // Rare: a coding_summary part that trailed the assistant entry (or whose turn
  // ended without a fresh assistant push) — stamp it onto the last assistant.
  // Copy-on-write: never mutate a message object owned by the resumable state.
  if (ctx.pendingCodingSummary) {
    for (let k = ctx.messages.length - 1; k >= 0; k--) {
      if (ctx.messages[k] && ctx.messages[k].role === 'assistant') {
        ctx.messages[k] = {
          ...ctx.messages[k],
          metadata: Object.assign({}, ctx.messages[k].metadata, { codingSummary: ctx.pendingCodingSummary }),
        };
        break;
      }
    }
    ctx.pendingCodingSummary = null;
  }
  const openActivity = ctx.openTurnHasUser
    ? openTurnActivityMessage(
      ctx.pendingToolCalls,
      ctx.openTurnSawThinking,
      ctx.openTurnActivityTimestamp,
      _takeTurnSegments(ctx, { excludeNarration: memdaNarrationSingleSourceEnabled() }),
      ctx.pendingProviderAttempts,
      ctx.openTurnPromptUuid,
    )
    : null;
  if (openActivity) _pushFoldMessage(ctx, openActivity);
  // mergeMemdaHistories CLONES every message into a fresh array, so the returned
  // history never aliases the resumable state's message objects.
  const merged = mergeMemdaHistories(ctx.messages, { duplicateWindowMs: 10 * 60 * 1000, turnBoundaryAware: true });
  attachDisplayParents(merged, ctx.parentByUuid);
  return merged;
}

// Fold a byte chunk: complete lines go through the fold; bytes after the last
// newline stay as the (byte-level, torn-UTF-8-safe) partial tail.
function _memdaFoldChunk(state, chunkBuf) {
  const buf = state.partialTail.length ? Buffer.concat([state.partialTail, chunkBuf]) : chunkBuf;
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl === -1) {
    state.partialTail = buf;
    return;
  }
  const completeText = buf.subarray(0, lastNl).toString('utf8');
  state.partialTail = Buffer.from(buf.subarray(lastNl + 1)); // copy: detach from the concat buffer
  for (const line of completeText.split('\n')) _memdaFoldLine(state, line);
}

function _cloneJson(value, fallback) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return fallback; }
}

// Read-path complement of `_serializeMemdaCheckpoint`'s write-cap (see the safety analysis on
// `_capCheckpointMessage` above — it applies verbatim here). A checkpoint that was PERSISTED
// before the write-cap shipped (or with the flag off at write time) can still carry an unbounded
// `fold.recentMessages`; capping only on write leaves every read of that already-bloated blob
// uncapped, which is exactly the redundant-copy source this bounds. Same flag
// (`CTM_MEMDA_CHECKPOINT_TEXT_CAP`), same byte budget, same permission-card exemption. Mutates
// `checkpoint.fold.recentMessages` entries in place and returns `checkpoint` for convenience.
//
// Deliberately does NOT touch `fold.pendingAssistantText` / `fold.pendingCodingSummary`: those are
// in-flight accumulators for an open, not-yet-committed turn that can span many resume round-trips
// (a long streamed response). Capping them here would permanently truncate a legitimately huge
// streamed turn on its next resume — the same carve-out the write-cap documents.
function _capCheckpointOnRead(checkpoint) {
  if (!checkpointTextCapEnabled()) return checkpoint;
  if (!checkpoint || typeof checkpoint !== 'object') return checkpoint;
  const fold = checkpoint.fold && typeof checkpoint.fold === 'object' ? checkpoint.fold : null;
  if (!fold) return checkpoint;
  if (Array.isArray(fold.recentMessages)) {
    for (const message of fold.recentMessages) _capCheckpointMessage(message, checkpointTextCapBytes());
  }
  // Heal an already-persisted checkpoint whose pending fold arrays were written
  // before this cap shipped (or with the flag off at write time) — same symmetry as the
  // recentMessages read-cap above, same accepted trade-off documented on `capPendingFoldEntry`.
  for (const name of ['pendingToolCalls', 'pendingTurnSegments', 'pendingProviderAttempts']) {
    if (Array.isArray(fold[name])) _capPendingFoldEntries(fold[name], checkpointTextCapBytes());
  }
  return checkpoint;
}

function _memdaCheckpointMessageKey(message) {
  const metadata = message?.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  const uuid = String(message?.uuid || metadata.uuid || '').trim();
  if (uuid) return `uuid:${uuid}`;
  const ordinal = Number(metadata.memdaSourceOrdinal);
  if (Number.isInteger(ordinal) && ordinal >= 0) return `ordinal:${ordinal}`;
  return '';
}

function _assignMemdaProjectionSourceOrdinals(messages, state, startOrdinal) {
  let nextSourceOrdinal = Math.max(0, Number(startOrdinal || 0));
  const ordinals = state.projectionSourceOrdinals && typeof state.projectionSourceOrdinals === 'object'
    ? state.projectionSourceOrdinals
    : Object.create(null);
  state.projectionSourceOrdinals = ordinals;
  for (const message of messages) {
    const metadata = message.metadata && typeof message.metadata === 'object'
      ? message.metadata : {};
    const key = _memdaCheckpointMessageKey(message);
    const messageOrdinal = Number(message.sourceSeq ?? metadata.memdaSourceOrdinal);
    const storedOrdinal = key ? Number(ordinals[key]) : NaN;
    const ordinal = Number.isInteger(messageOrdinal) && messageOrdinal >= 0
      ? messageOrdinal
      : (Number.isInteger(storedOrdinal) && storedOrdinal >= 0 ? storedOrdinal : nextSourceOrdinal);
    message.sourceSeq = ordinal;
    if (!message.uuid) message.metadata = { ...metadata, memdaSourceOrdinal: ordinal };
    if (key) ordinals[key] = ordinal;
    nextSourceOrdinal = Math.max(nextSourceOrdinal, ordinal + 1);
  }
  return nextSourceOrdinal;
}

function _syncMemdaRawMessageOrdinals(state, projection) {
  const ordinalByKey = new Map();
  for (const message of projection) {
    const key = _memdaCheckpointMessageKey(message);
    if (key) ordinalByKey.set(key, message.sourceSeq);
  }
  for (const message of state.messages) {
    const key = _memdaCheckpointMessageKey(message);
    const ordinal = key ? Number(ordinalByKey.get(key)) : NaN;
    if (Number.isInteger(ordinal) && ordinal >= 0) message.sourceSeq = ordinal;
  }
}

function _retainMemdaProjectionOrdinals(state, projection) {
  const retained = Object.create(null);
  for (const message of projection) {
    const key = _memdaCheckpointMessageKey(message);
    const ordinal = Number(message.sourceSeq);
    if (key && Number.isInteger(ordinal) && ordinal >= 0) retained[key] = ordinal;
  }
  state.projectionSourceOrdinals = retained;
}

// Module-level counter + log-once for keyless-row drops
// during incremental fold (see the `if (!key)` branch in foldMemdaIncrementalDelta below).
let _memdaKeylessDroppedCount = 0;
let _memdaKeylessDropWarned = false;
function memdaKeylessDroppedRowsTotal() {
  return _memdaKeylessDroppedCount;
}
function _resetMemdaKeylessDroppedRowsForTest() {
  srv.$set('_memdaKeylessDroppedCount', 0);
  srv.$set('_memdaKeylessDropWarned', false);
}

function _memdaCheckpointFold(checkpoint = {}) {
  const fold = checkpoint?.fold && typeof checkpoint.fold === 'object' ? checkpoint.fold : {};
  const state = _newMemdaParseState();
  state.partialTail = checkpoint.partialTailBase64
    ? Buffer.from(String(checkpoint.partialTailBase64), 'base64')
    : Buffer.alloc(0);
  for (const name of [
    'pendingToolCalls', 'pendingTurnSegments', 'pendingProviderAttempts',
  ]) {
    if (Array.isArray(fold[name])) state[name] = _cloneJson(fold[name], []);
  }
  for (const name of [
    'openTurnSawThinking', 'openTurnHasUser',
  ]) state[name] = !!fold[name];
  for (const name of [
    'openTurnActivityTimestamp', 'lastEventTimestamp', 'openTurnPromptUuid', 'pendingAssistantText',
    'pendingAssistantTimestamp', 'pendingAssistantUuid',
  ]) state[name] = String(fold[name] || '');
  state.pendingAssistantParent = fold.pendingAssistantParent == null
    ? null : String(fold.pendingAssistantParent);
  state.pendingCodingSummary = fold.pendingCodingSummary && typeof fold.pendingCodingSummary === 'object'
    ? _cloneJson(fold.pendingCodingSummary, null) : null;
  state.syntheticActivityOrdinal = Math.max(0, Number(fold.syntheticActivityOrdinal || 0));
  state.projectionSourceOrdinals = Object.create(null);
  for (const pair of Array.isArray(fold.projectionSourceOrdinals) ? fold.projectionSourceOrdinals : []) {
    if (!Array.isArray(pair) || !pair[0]) continue;
    const ordinal = Number(pair[1]);
    if (Number.isInteger(ordinal) && ordinal >= 0) state.projectionSourceOrdinals[String(pair[0])] = ordinal;
  }
  state.pendingTurnSegmentsDropped = Math.max(0, Number(fold.pendingTurnSegmentsDropped || 0));
  state.pendingTurnSegmentsDroppedChars = Math.max(0, Number(fold.pendingTurnSegmentsDroppedChars || 0));
  state.completedActivityOwners = new Set(Array.isArray(fold.completedActivityOwners) ? fold.completedActivityOwners : []);
  state.parentByUuid = Object.create(null);
  for (const pair of Array.isArray(fold.parentLinks) ? fold.parentLinks : []) {
    if (!Array.isArray(pair) || !pair[0]) continue;
    state.parentByUuid[String(pair[0])] = pair[1] == null ? null : String(pair[1]);
  }
  state.messages = _cloneJson(Array.isArray(fold.recentMessages) ? fold.recentMessages : [], []);
  state.compactionRowsByOperationId = new Map();
  for (let index = 0; index < state.messages.length; index += 1) {
    const operationId = state.messages[index]?.metadata?.operationId;
    if (operationId && state.messages[index]?.metadata?.kind === 'compact_boundary') {
      state.compactionRowsByOperationId.set(String(operationId), index);
    }
  }
  const recentByUuid = new Map(state.messages
    .filter((message) => message?.uuid)
    .map((message) => [String(message.uuid), message]));
  state.permissionCards = new Map();
  for (const pair of Array.isArray(fold.permissionCards) ? fold.permissionCards : []) {
    if (!Array.isArray(pair) || !pair[0] || !pair[1]) continue;
    const card = recentByUuid.get(String(pair[1].uuid || '')) || _cloneJson(pair[1], null);
    if (card) state.permissionCards.set(String(pair[0]), card);
  }
  state.sessionMeta = fold.sessionMeta && typeof fold.sessionMeta === 'object'
    ? _cloneJson(fold.sessionMeta, {}) : {};
  return state;
}

function createMemdaDeltaCheckpoint(options = {}) {
  const consumedBytes = Math.max(0, Number(options.consumedBytes || 0));
  return {
    version: MEMDA_DELTA_CHECKPOINT_VERSION,
    consumedBytes,
    prefixGuard: String(options.prefixGuard || (consumedBytes === 0 ? 'empty' : '')),
    partialTailBase64: String(options.partialTailBase64 || ''),
    nextSourceOrdinal: Math.max(0, Number(options.nextSourceOrdinal || 0)),
    rowCount: Math.max(0, Number(options.rowCount || 0)),
    promptCount: Math.max(0, Number(options.promptCount || 0)),
    fold: {
      recentMessages: [],
      permissionCards: [],
      parentLinks: [],
      pendingToolCalls: [],
      openTurnSawThinking: false,
      openTurnActivityTimestamp: '',
      lastEventTimestamp: '',
      openTurnHasUser: false,
      openTurnPromptUuid: '',
      pendingAssistantText: '',
      pendingAssistantTimestamp: '',
      pendingAssistantUuid: '',
      pendingAssistantParent: null,
      pendingCodingSummary: null,
      syntheticActivityOrdinal: 0,
      projectionSourceOrdinals: [],
      pendingTurnSegments: [],
      pendingTurnSegmentsDropped: 0,
      pendingTurnSegmentsDroppedChars: 0,
      completedActivityOwners: [],
      pendingProviderAttempts: [],
      sessionMeta: _cloneJson(options.sessionMeta || {}, {}),
    },
    rebuildProjection: options.rebuildProjection === true,
    cleanupPending: options.cleanupPending === true,
  };
}

function isMemdaDeltaCheckpoint(value) {
  return !!value && Number(value.version) === MEMDA_DELTA_CHECKPOINT_VERSION
    && Number.isFinite(Number(value.consumedBytes))
    && value.fold && typeof value.fold === 'object';
}

function _serializeMemdaCheckpoint(state, options = {}) {
  const parentLinks = Object.entries(state.parentByUuid || {}).slice(-MEMDA_DELTA_PARENT_LINKS);
  const recentMessages = _cloneJson(
    state.messages.slice(-MEMDA_DELTA_RECENT_MESSAGES),
    [],
  );
  // The pending fold arrays are cloned here (not inline in the `fold` object
  // literal below) so the cap runs exactly once, before either the object literal or
  // `_compactMemdaCheckpoint` sees them — mirrors `recentMessages`'s cap-then-use ordering above.
  const pendingToolCalls = _cloneJson(state.pendingToolCalls, []);
  const pendingTurnSegments = _cloneJson(state.pendingTurnSegments, []);
  const pendingProviderAttempts = _cloneJson(state.pendingProviderAttempts, []);
  if (checkpointTextCapEnabled()) {
    for (const message of recentMessages) _capCheckpointMessage(message, checkpointTextCapBytes());
    _capPendingFoldEntries(pendingToolCalls, checkpointTextCapBytes());
    _capPendingFoldEntries(pendingTurnSegments, checkpointTextCapBytes());
    _capPendingFoldEntries(pendingProviderAttempts, checkpointTextCapBytes());
  }
  const permissionCards = [];
  for (const [permId, card] of state.permissionCards.entries()) {
    if (card?.metadata?.permission?.status === 'pending') {
      permissionCards.push([permId, _cloneJson(card, null)]);
    }
  }
  const checkpoint = {
    version: MEMDA_DELTA_CHECKPOINT_VERSION,
    consumedBytes: Math.max(0, Number(options.consumedBytes || 0)),
    prefixGuard: String(options.prefixGuard || ''),
    partialTailBase64: state.partialTail.length ? state.partialTail.toString('base64') : '',
    nextSourceOrdinal: Math.max(0, Number(options.nextSourceOrdinal || 0)),
    rowCount: Math.max(0, Number(options.rowCount || 0)),
    promptCount: Math.max(0, Number(options.promptCount || 0)),
    fold: {
      recentMessages,
      permissionCards,
      parentLinks,
      pendingToolCalls,
      openTurnSawThinking: !!state.openTurnSawThinking,
      openTurnActivityTimestamp: state.openTurnActivityTimestamp || '',
      lastEventTimestamp: state.lastEventTimestamp || '',
      openTurnHasUser: !!state.openTurnHasUser,
      openTurnPromptUuid: state.openTurnPromptUuid || '',
      pendingAssistantText: state.pendingAssistantText || '',
      pendingAssistantTimestamp: state.pendingAssistantTimestamp || '',
      pendingAssistantUuid: state.pendingAssistantUuid || '',
      pendingAssistantParent: state.pendingAssistantParent == null ? null : state.pendingAssistantParent,
      pendingCodingSummary: _cloneJson(state.pendingCodingSummary, null),
      syntheticActivityOrdinal: Math.max(0, Number(state.syntheticActivityOrdinal || 0)),
      projectionSourceOrdinals: Object.entries(state.projectionSourceOrdinals || {}).slice(-MEMDA_DELTA_RECENT_MESSAGES),
      pendingTurnSegments,
      pendingTurnSegmentsDropped: Math.max(0, Number(state.pendingTurnSegmentsDropped || 0)),
      pendingTurnSegmentsDroppedChars: Math.max(0, Number(state.pendingTurnSegmentsDroppedChars || 0)),
      completedActivityOwners: Array.from(state.completedActivityOwners || []).slice(-64),
      pendingProviderAttempts,
      sessionMeta: _cloneJson(state.sessionMeta || {}, {}),
    },
  };
  return _compactMemdaCheckpoint(checkpoint);
}
// @a4-epilogue-begin
srv.$provide({
  get _memdaFoldLine() { return _memdaFoldLine; }, get _memdaFinishHistory() { return _memdaFinishHistory; },
  get _memdaFoldChunk() { return _memdaFoldChunk; }, get _cloneJson() { return _cloneJson; },
  get _capCheckpointOnRead() { return _capCheckpointOnRead; },
  get _memdaCheckpointMessageKey() { return _memdaCheckpointMessageKey; },
  get _assignMemdaProjectionSourceOrdinals() { return _assignMemdaProjectionSourceOrdinals; },
  get _syncMemdaRawMessageOrdinals() { return _syncMemdaRawMessageOrdinals; },
  get _retainMemdaProjectionOrdinals() { return _retainMemdaProjectionOrdinals; },
  get _memdaKeylessDroppedCount() { return _memdaKeylessDroppedCount; }, set _memdaKeylessDroppedCount(v) { _memdaKeylessDroppedCount = v; },
  get _memdaKeylessDropWarned() { return _memdaKeylessDropWarned; }, set _memdaKeylessDropWarned(v) { _memdaKeylessDropWarned = v; },
  get memdaKeylessDroppedRowsTotal() { return memdaKeylessDroppedRowsTotal; },
  get _resetMemdaKeylessDroppedRowsForTest() { return _resetMemdaKeylessDroppedRowsForTest; },
  get _memdaCheckpointFold() { return _memdaCheckpointFold; },
  get createMemdaDeltaCheckpoint() { return createMemdaDeltaCheckpoint; },
  get isMemdaDeltaCheckpoint() { return isMemdaDeltaCheckpoint; },
  get _serializeMemdaCheckpoint() { return _serializeMemdaCheckpoint; },
}, 'fffffffffllffffff');
}; // @a4-epilogue-end
