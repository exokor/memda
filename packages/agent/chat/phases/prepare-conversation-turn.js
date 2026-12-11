'use strict';

/**
 * Attach `opts.userMessageParts`
 * (`Array<{ id?, part_type, content }>`) to the user row this turn just wrote — the
 * Slack inbound card and the draft status strip ride WITH the message, atomically
 * with it, so the client never renders the raw draft prompt as the message.
 *
 * A part write failure is REPORT (console.warn with the session id) and nothing
 * else: the message itself is already saved, and a display part must never turn a
 * delivered turn into a failed one.
 */
async function writeUserMessageParts(ctx, messageId) {
  const parts = Array.isArray(ctx.opts.userMessageParts) ? ctx.opts.userMessageParts : [];
  for (const part of parts) {
    if (!part || !part.part_type) continue;
    try {
      await ctx.writeBrain('insertChatMessagePart', [{
        id: part.id,
        session_id: ctx.sessionId,
        message_id: messageId,
        part_type: part.part_type,
        content: part.content,
      }]);
    } catch (err) {
      // REPORT: see the header — the user row is already durable.
      console.warn(`[chat] Failed to persist user message part (${part.part_type}) for session ${ctx.sessionId}: ${err && err.message}`);
    }
  }
}

// Extracted from chat.js: one bounded phase with explicit value/state inputs.
async function prepareConversationTurnPhase(ctx) {
    try {
      if (ctx.opts.editOfMessageId) {
        ctx.runState._editTurn = await ctx.readBrain('resolveConversationTurnBySourceMessage', [ctx.sessionId, ctx.opts.editOfMessageId]);
        if (!ctx.runState._editTurn) {
          const editError = new Error('The prompt selected for editing is not in this conversation session');
          editError.code = 'MEMDA_EDIT_PROMPT_NOT_FOUND';
          throw editError;
        }
      } else if (ctx.opts.retryOfMessageId) {
        ctx.runState._retryTurn = await ctx.readBrain('resolveConversationTurnBySourceMessage', [ctx.sessionId, ctx.opts.retryOfMessageId]);
      } else if (!ctx.opts.editOfMessageId) {
        const projection = await ctx.readBrain('getConversationProjection', [ctx.sessionId]);
        const previous = projection?.turns?.at(-1);
        const latestAttempt = previous?.attempts?.at(-1);
        if (previous && previous.prompt === String(ctx.message)
          && latestAttempt && ['failed', 'cancelled', 'interrupted'].includes(latestAttempt.status)) {
          ctx.runState._retryTurn = previous;
        }
      }
    } catch (error) {
      if (ctx.opts.editOfMessageId) throw error;
      ctx.runState._retryTurn = null;
    }
    // Save user message FIRST (before calling Claude) so it gets an earlier timestamp.
    // When attachments are present we generate the id upfront so the
    // attachment-storage layer can create a per-message directory under
    // <data-dir>/chat-attachments/<id>/.
    const persistUserTurn = !ctx.opts._fallbackRetry && !ctx.runState._retryTurn;
    // Durable branch-tree identity: honor a client-minted id + an explicit parent (an
    // edit-resend sibling); otherwise mint a uuid and let insertChatMessage default the
    // parent to the session head (linear append). _userMessageId/_userParentUuid are
    // echoed in the response so the client can stamp the optimistic bubbles.
    const { randomUUID: uuidv4 } = require('node:crypto');
    if (ctx.runState._retryTurn) {
      ctx.runState._userMessageId = ctx.runState._retryTurn.source_message_id || ctx.opts.retryOfMessageId || null;
      ctx.runState._conversationTurn = ctx.runState._retryTurn;
    } else if (ctx._hasAttachments && persistUserTurn) {
      ctx.runState._userMessageId = ctx.opts.clientMessageId || uuidv4();
      const storage = require('../attachment-storage');
      const persisted = await storage.persistAttachments(ctx.runState._userMessageId, ctx.opts.attachments);
      const saved = await ctx.writeBrain('insertChatMessage', [{
        id: ctx.runState._userMessageId,
        role: 'user', content: ctx.message,
        channel: ctx.channel, session_id: ctx.sessionId,
        parent_uuid: ctx.opts.parentUuid,
        attachments: persisted,
      }]);
      ctx.runState._userParentUuid = saved.parent_uuid;
      ctx.recordSessionMessage('user', ctx.message, {
        dbMessageId: ctx.runState._userMessageId,
        attachments: persisted,
        ...(ctx.opts.editOfMessageId ? { uuid: ctx.runState._userMessageId, parentUuid: ctx.runState._userParentUuid } : {}),
      });
      // Durable display parts on the user row (this branch already requires
      // persistUserTurn).
      await writeUserMessageParts(ctx, ctx.runState._userMessageId);
    } else if (persistUserTurn) {
      const saved = await ctx.writeBrain('insertChatMessage', [{
        id: ctx.opts.clientMessageId || uuidv4(),
        role: 'user', content: ctx.message,
        channel: ctx.channel, session_id: ctx.sessionId,
        parent_uuid: ctx.opts.parentUuid,
      }]);
      ctx.runState._userMessageId = saved.id;
      ctx.runState._userParentUuid = saved.parent_uuid;
      ctx.recordSessionMessage('user', ctx.message,
        ctx.opts.editOfMessageId ? { uuid: ctx.runState._userMessageId, parentUuid: ctx.runState._userParentUuid } : undefined);
      // Durable display parts on the user row (guarded by persistUserTurn —
      // this branch only runs when it is true).
      await writeUserMessageParts(ctx, ctx.runState._userMessageId);
    }
    // Registration retries with backoff on failure (never silent/permanent); see
    // lib/conversation-registration-retry.js.
    if (persistUserTurn) {
      ctx.runState._conversationTurn = await ctx.registerConversationTurn({
        sessionId: ctx.sessionId, message: ctx.message, opts: ctx.opts, readBrain: ctx.readBrain, writeBrain: ctx.writeBrain, conversationSourcePayloadHash: ctx.conversationSourcePayloadHash,
        hasAttachments: ctx._hasAttachments, editTurn: ctx.runState._editTurn,
        userMessageId: ctx.runState._userMessageId, userParentUuid: ctx.runState._userParentUuid,
      });
    }
    if (ctx.runState._conversationTurn) {
      try {
        const projection = await ctx.readBrain('getConversationProjection', [ctx.sessionId, { include_deleted: true }]);
        const turn = projection?.turns?.find((item) => item.id === ctx.runState._conversationTurn.id);
        ctx.runState._attemptCountBefore = turn?.attempts?.length || 0;
        ctx.runState._contextGeneration = Number(projection?.session?.context_generation || 1);
      } catch { /* expected: getConversationProjection read after turn registration — a projection failure leaves the 0-attempts/generation-1 defaults, and the failure path re-reads the ledger before appending its own run attempt */ }
    }

    const ownerName = await ctx.readBrain('getOwnerName') || 'Owner';
    if (await ctx._needsWeatherLocationClarification({
      message: ctx.routingMessage,
      topics: ctx.queryTopics,
      intent: ctx.intent,
      ownerName,
      sessionId: ctx.sessionId,
      currentLocationSummary: ctx.currentLocationSummary,
    })) {
      const clarification = ctx._buildWeatherLocationClarification(ctx.routingMessage);
      const assistantMessage = await ctx.writeBrain('insertChatMessage', [{
        role: 'assistant',
        content: clarification,
        channel: ctx.channel,
        session_id: ctx.sessionId,
      }]);
      ctx.recordSessionMessage('assistant', clarification, {
        dbMessageId: assistantMessage.id,
        final: true,
        guard: 'weather_location_required',
      });
      try {
        await ctx.writeBrain('upsertSession', [{
          id: ctx.sessionId,
          channel: ctx.channel,
          summary: clarification,
          turn_count: 1,
          token_estimate: ctx.estimateTokens(ctx.message) + ctx.estimateTokens(clarification),
        }]);
      } catch (sessionErr) {
        console.error('[chat] Failed to save weather clarification session:', sessionErr.message);
      }

      const latencyMs = Date.now() - ctx.chatStartTime;
      await ctx.sessionRecorder.flush();
      return { earlyResult: {
        reply: clarification,
        model: 'memda-location-guard',
        provider: 'memda',
        lastTurnReply: clarification,
        latencyMs,
        tokens: { input: 0, output: 0 },
        cost: 0,
        toolCalls: [],
        latencyBreakdown: { ...ctx.timings, weatherLocationGuard: true },
        silentReply: false,
        ...(ctx.opts.includeSessionFile ? { sessionFile: ctx.sessionRecorder.filePath } : {}),
      } };
    }

    // Load recent chat history, resuming from compacted state if available.
    // The shared turn builder is the provider-boundary authority: it projects
    // the active branch, repairs interrupted tool trails, and pins this user
    // turn exactly once.
    const chatSessionId = ctx.sessionId;
    let persistedMessages;
    const contextOverride = Array.isArray(ctx.opts.contextMessages) && ctx.opts.contextMessages.length
      ? ctx.opts.contextMessages
      : [];
    // Always retain an authoritative persisted fallback. Client context can
    // supersede it only after TurnContextBuilder validates the current id and
    // parent edge against this turn's branch identity.
    const chatHistoryLimit = ctx._chatHistoryLimit();
    const persistedAll = await ctx.readBrain('listChatMessages', [{
      session_id: chatSessionId,
      ...(chatHistoryLimit > 0 ? { limit: chatHistoryLimit } : {}),
    }]);
    const tombstonedSourceIds = new Set(
      (await ctx.readBrain('listConversationTombstonedSourceMessageIds', [chatSessionId])).map(String)
    );
    const persisted = persistedAll.filter((row) => !tombstonedSourceIds.has(String(row.id || '')));
    persistedMessages = persisted.map(ctx.rowToChatMessage);
    const contextTokenBudget = Number.isFinite(Number(ctx.opts.contextTokenBudget))
      ? Number(ctx.opts.contextTokenBudget)
      : Math.floor(ctx.chatContextWindow * 0.6);
    const turnContext = ctx.buildTurnContext({
      mode: 'chat',
      contextMessages: contextOverride.length > 0 ? contextOverride : null,
      persistedMessages,
      currentMessage: ctx.message,
      attachmentBlocks: ctx.runState._attachmentBlocks,
      parentUuid: ctx.opts.parentUuid || ctx.runState._userParentUuid || null,
      currentMessageId: ctx.runState._userMessageId || ctx.opts.clientMessageId || null,
      contextTokenBudget,
    });
    // The budget formula is unchanged — only surface when history was
    // actually dropped, and which window/source that budget was derived from,
    // so a truncation next to an UNVERIFIED (floor) window is visible.
    if (turnContext?.validation?.truncated) {
      ctx.onProgress?.({ type: 'history_truncated', window: ctx.chatContextWindow, source: ctx.chatContextWindowSource });
    }
    const messages = ctx.buildProviderMessagesForChat({
      historyMessages: turnContext.providerMessages,
      currentMessage: ctx.message,
      attachmentBlocks: ctx.runState._attachmentBlocks,
      provider: ctx.runState.provider.type || ctx.targetProviderType,
      model: ctx.runState.selectedModel,
      parentUuid: ctx.opts.parentUuid || ctx.runState._userParentUuid || null,
      currentMessageId: ctx.runState._userMessageId || ctx.opts.clientMessageId || null,
      contextTokenBudget,
    });
    ctx.runState._attemptContextMessages = JSON.parse(JSON.stringify(messages));

  return { messages };

}

module.exports = { prepareConversationTurnPhase };
