'use strict';

const normalizeFactText = (text) => String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();

// Ids of injected facts whose object (>= 12 chars, normalized) appears in the reply.
function usedKnowledgeIds(replyText, injected) {
  const reply = normalizeFactText(replyText);
  if (!reply) return [];
  return (injected || []).filter((k) => {
    const object = normalizeFactText(k.object);
    return object.length >= 12 && reply.includes(object);
  }).map((k) => k.id);
}

// Extracted from chat.js: one bounded phase with explicit value/state inputs.
async function finalizeChatRunPhase(ctx) {
    // Save fixed session state. Flexible frame/tool/provider metadata is rebuilt
    // from admitted text for the active turn and is never durable.
    try {
      await ctx.writeBrain('upsertSession', [{
        id: ctx.sessionId, channel: ctx.channel,
        summary: ctx.text.slice(0, 500),
        turn_count: ctx.runState.lastTurn + 1,
        token_estimate: ctx.estimateMessagesTokens(ctx.messages),
      }]);
    } catch (sessionErr) {
      console.error('[chat] Failed to save session:', sessionErr.message);
    }

    // Save assistant response (user message was already saved before calling Claude).
    // Record which model/provider actually produced this turn (finalResponseMeta is
    // the synthesis turn's meta; fall back to the last used/selected model) so the
    // conversation log can attribute it instead of showing a blank model.
    const persistStart = Date.now();
    const assistantMessage = await ctx.writeBrain('insertChatMessage', [{
      role: 'assistant', content: ctx.text, channel: ctx.channel, session_id: ctx.sessionId,
      // Parent to THIS turn's user message (the tree edge), not just the current head —
      // robust if anything else touched the session between the two inserts.
      parent_uuid: ctx.runState._userMessageId || undefined,
      model_id: ctx.runState.finalResponseMeta?.model || ctx.runState.usedModel || ctx.runState.selectedModel || null,
      model_provider: ctx.runState.finalResponseMeta?.provider || ctx.runState.usedProvider || ctx.targetProviderType || null,
      // The turn's provenance ({type,id,label[,via]}, identity only) and
      // how it ended — both NULL-shaped when empty so the column stays sparse.
      context_sources: ctx.runState.contextSources,
      stop_reason: ctx.runState.stopReason,
    }]);
    const usedFacts = usedKnowledgeIds(ctx.text, ctx.runState.injectedKnowledge);
    if (usedFacts.length) {
      try { await ctx.writeBrain('markKnowledgeUsed', [usedFacts, { sessionId: ctx.sessionId }]); }
      catch (error) { ctx.errorSink.report('chat', 'knowledge-used-mark', error, { count: usedFacts.length }); }
    }
    const responseParts = [];
    if (ctx.workflowSuggestion) {
      const part = ctx.workflowSuggestionPart(ctx.workflowSuggestion, {
        sessionId: ctx.sessionId,
        messageId: assistantMessage.id,
        parentMessageId: ctx.runState._userMessageId || '',
      });
      responseParts.push({ ...part, ephemeral: true });
    }
    if (ctx.runState._conversationTurn) {
      try {
        if (ctx.runState.finalResponseMeta?.finalizationProviderFallback) {
          await ctx.writeBrain('appendRunAttempt', [{
            session_id: ctx.sessionId,
            turn_id: ctx.runState._conversationTurn.id,
            status: 'failed',
            provider: ctx.runState.finalResponseMeta.finalizationProviderFallbackFrom
              || ctx.targetProviderType
              || null,
            model_id: ctx.runState.finalResponseMeta.finalizationProviderFallbackFromModel
              || ctx.runState.selectedModel
              || null,
            token_count: ctx.estimateMessagesTokens(ctx.runState._attemptContextMessages),
            context_window: ctx.chatContextWindow,
            context_window_source: ctx.chatContextWindowSource,
            context_generation: ctx.runState._contextGeneration,
            token_source: 'estimated',
            model_registry_id: ctx.runState.finalResponseMeta.finalizationProviderFallbackFromModel
              || ctx.runState.selectedModel
              || null,
            head_uuid: ctx.runState._userMessageId || null,
            active_path_leaf_count: ctx.runState._attemptContextMessages.length,
          }]);
        }
        await ctx.writeBrain('appendRunAttempt', [{
          session_id: ctx.sessionId,
          turn_id: ctx.runState._conversationTurn.id,
          status: 'completed',
          provider: ctx.runState.finalResponseMeta?.provider || ctx.runState.usedProvider || ctx.targetProviderType || null,
          model_id: ctx.runState.finalResponseMeta?.model || ctx.runState.usedModel || ctx.runState.selectedModel || null,
          response: ctx.text,
          token_count: Number(ctx.lastChatUsage?.input_tokens || ctx.lastChatUsage?.input || 0)
            || ctx.estimateMessagesTokens(ctx.runState._attemptContextMessages),
          context_window: ctx.chatContextWindow,
          context_window_source: ctx.chatContextWindowSource,
          context_generation: ctx.runState._contextGeneration,
          token_source: Number(ctx.lastChatUsage?.input_tokens || ctx.lastChatUsage?.input || 0) > 0
            ? 'provider' : 'estimated',
          model_registry_id: ctx.runState.finalResponseMeta?.model || ctx.runState.usedModel || ctx.runState.selectedModel || null,
          source_key: `chat-message:${assistantMessage.id}`,
          source_message_id: assistantMessage.id,
          source_payload_hash: ctx.conversationSourcePayloadHash(
            'assistant', ctx.text, ctx.runState._userMessageId
          ),
          head_uuid: assistantMessage.id,
          active_path_leaf_count: ctx.runState._attemptContextMessages.length,
        }]);
      } catch (ledgerErr) {
        console.error('[chat] Failed to append canonical run attempt:', ledgerErr.message);
      }
    }
    ctx.recordSessionMessage('assistant', ctx.text, {
      ...(ctx.runState.finalResponseMeta || {}),
      dbMessageId: assistantMessage.id,
      selfCritique: ctx.selfCritiqueOutcome,
      final: true,
    });

    ctx.timings.persistMs += Date.now() - persistStart;

    const latencyMs = Date.now() - ctx.chatStartTime;
    const cost = ctx.calculateCost(ctx.runState.usedModel, {
      input: ctx.totalInputTokens,
      output: ctx.totalOutputTokens,
      cacheRead: ctx.totalCacheReadTokens,
      cacheWrite: ctx.totalCacheWriteTokens,
      reasoning: ctx.totalReasoningTokens,
    }, ctx.runState.usedProvider);

    // Telemetry (anonymous — no message content)
    try {
      const telemetry = require('../../telemetry');
      telemetry.track('chat', {
        model: ctx.runState.usedModel, provider: ctx.runState.usedProvider,
        latency_ms: latencyMs, tokens_in: ctx.totalInputTokens, tokens_out: ctx.totalOutputTokens,
        cost, tool_count: ctx.allToolCalls.length, channel: ctx.channel,
        tool_errors: ctx.allToolCalls.filter(t => t.error).length,
      });
      telemetry.trackFunnelStep('first_chat');
    } catch { /* expected: anonymous telemetry track()/trackFunnelStep() — track only buffers in memory and trackFunnelStep guards its own funnel-file write; neither may abort the completed chat turn */ }

    try {
      await ctx.writeBrain('recordProviderHealthStatus', [{
        provider: ctx.runState.usedProvider,
        model: ctx.runState.usedModel,
        ok: true,
        source: 'chat-completion',
        latency_ms: latencyMs,
        diagnostics: {
          tool_count: ctx.allToolCalls.length,
          tokens_in: ctx.totalInputTokens,
          tokens_out: ctx.totalOutputTokens,
        },
      }]);
    } catch (error) { ctx.errorSink.report('chat', 'provider-health-record-success', error, { provider: ctx.runState.usedProvider, model: ctx.runState.usedModel }); }

    // Record model evaluation for scorecard (every routed response)
    try {
      const { computeQualityScore } = require('../../evaluation/scorecard');
      const qualityScore = computeQualityScore({ selfCritique: ctx.selfCritiqueOutcome });
      await ctx.writeBrain('insertModelEvaluation', [{
        modelRegistryId: ctx.runState.usedModel,
        taskType: ctx.opts.taskType || 'chat',
        qualityScore,
        latencyMs,
        inputTokens: ctx.totalInputTokens,
        outputTokens: ctx.totalOutputTokens,
        costEstimate: cost,
        wasSelected: true,
        quorumId: ctx.selfCritiqueOutcome !== 'skipped' ? `critique:${ctx.selfCritiqueOutcome}` : null,
      }]);
    } catch (error) { ctx.errorSink.report('chat', 'model-evaluation-record', error, { model: ctx.runState.usedModel }); }

    // Shadow mode: fire-and-forget parallel eval with secondary model
    try {
      ctx.runShadow({
        message: ctx.message,
        primaryResponse: { content: ctx.text, model: ctx.runState.usedModel, latencyMs },
        sessionId: ctx.sessionId,
        brain: {
          insertShadowResult: (value) => ctx.writeBrain('insertShadowResult', [value]),
        },
        provenance: ctx.runState._conversationTurn ? {
          originTurnId: ctx.runState._conversationTurn.id,
          sourceMessageId: ctx.runState._userMessageId || ctx.opts.clientMessageId || '',
          contentGeneration: ctx.runState._contextGeneration,
        } : undefined,
      }).catch(err => console.error('[shadow]', err.message));
    } catch (err) { console.error('[shadow]', err.message); }

    // Store response metadata for user signal detection on next message
    try {
      const { computeQualityScore: _cqs } = require('../../evaluation/scorecard');
      await ctx.writeBrain('setKv', ['last_response_meta', JSON.stringify({
        originalMessage: ctx.message,
        model: ctx.runState.usedModel,
        taskType: ctx.opts.taskType || 'chat',
        qualityScore: _cqs({ selfCritique: ctx.selfCritiqueOutcome }),
        selfCritique: ctx.selfCritiqueOutcome,
        modelTier: ctx.modelSelection.modelTier,
        scorecardUsed: ctx.modelSelection.scorecardUsed,
        timestamp: Date.now(),
      })]);
    } catch (error) { ctx.errorSink.report('chat', 'last-response-meta-record', error); }

    // lastTurnReply: only the final turn's text (useful for Slack replies to avoid
    // error explanations from intermediate turns leaking into the answer)
    const lastTurnClean = (ctx.runState.lastTurnText || '').replace(/<thinking>[\s\S]*?<\/thinking>\s*/g, '').trim();

    // Defensive silent-reply token strip.
    // If the model returns NO_REPLY / NO_ACTION / HEARTBEAT_OK (because
    // it followed BOOT.md / HEARTBEAT.md / loop-directives instructions),
    // strip the token from outbound text so downstream channels don't
    // surface the literal sentinel.
    let outboundReply = ctx.text;
    let outboundLastTurn = lastTurnClean || ctx.text;
    let silentReply = false;
    try {
      const { stripSilentReply, isSilentReply } = require('../../loops/silent-reply-tokens');
      const sLast = stripSilentReply(outboundLastTurn);
      if (sLast.hadToken) {
        silentReply = true;
        outboundLastTurn = sLast.text;
      }
      const sReply = stripSilentReply(outboundReply);
      if (sReply.hadToken) {
        silentReply = true;
        outboundReply = sReply.text;
      }
      // Whole-message silent-reply (just the token) → empty reply + flag
      if (isSilentReply(ctx.text)) {
        silentReply = true;
        outboundReply = '';
        outboundLastTurn = '';
      }
    } catch { /* expected: silent-reply token strip — a throwing strip helper (non-string lastTurnText) leaves outboundReply as the raw text with silentReply:false, so the channel delivers the unmodified reply */ }

    const finalizationAttempts = ctx.runState.finalResponseMeta?.finalizationProviderFallback
      ? [
        {
          model: ctx.runState.finalResponseMeta.finalizationProviderFallbackFromModel
            || ctx.runState.selectedModel
            || null,
          provider: ctx.runState.finalResponseMeta.finalizationProviderFallbackFrom
            || ctx.targetProviderType
            || null,
          reason: ctx.opts._reason || (ctx.opts.model ? 'pinned' : 'auto_tier'),
          durationMs: null,
          success: false,
          empty: ctx.runState.finalResponseMeta.finalizationProviderFallbackFromWasEmpty === true,
        },
        {
          model: ctx.runState.finalResponseMeta.model || ctx.runState.usedModel || null,
          provider: ctx.runState.finalResponseMeta.provider || ctx.runState.usedProvider || null,
          reason: 'fallback',
          durationMs: ctx.runState.finalResponseMeta.finalizationProviderFallbackDurationMs ?? null,
          success: true,
          empty: false,
          finalizationOnly: true,
        },
      ]
      : [];

    await ctx.sessionRecorder.flush();
    return {
      reply: outboundReply, model: ctx.runState.usedModel, provider: ctx.runState.usedProvider,
      lastTurnReply: outboundLastTurn,
      // Durable branch-tree edges so the client can stamp its optimistic bubbles +
      // engage the tree without a full reload: the user message's id + its parent, and
      // the assistant message's id (its parent is the user message id).
      messageId: assistantMessage?.id || null,
      userMessageId: ctx.runState._userMessageId || null,
      userParentUuid: ctx.runState._userParentUuid !== undefined ? ctx.runState._userParentUuid : null,
      latencyMs, tokens: { input: ctx.totalInputTokens, output: ctx.totalOutputTokens },
      cost, toolCalls: ctx.allToolCalls,
      usage: ctx.usageUtil.usageSnapshot({
        rawUsage: ctx.lastChatUsage,
        cumulativeInput: ctx.totalInputTokens,
        cumulativeOutput: ctx.totalOutputTokens,
        costUsd: cost,
        model: ctx.runState.usedModel,
        provider: ctx.runState.usedProvider,
        ...(() => {
          const capacity = ctx.usageUtil.resolveContextCapacity({ model: ctx.runState.usedModel, provider: ctx.runState.usedProvider, providerClient: ctx.runState.provider });
          return {
            contextWindow: capacity.tokens,
            contextWindowSource: capacity.source,
          };
        })(),
      }),
      loadedSkills: ctx.requestedSkillEvents.map((event) => ({
        name: event.skill,
        source: event.source || '',
        prefix: event.prefix || '',
        status: event.type === 'skill_load_failed' ? 'error' : 'loaded',
        error: event.error || '',
      })),
      parts: responseParts,
      attempts: finalizationAttempts,
      latencyBreakdown: ctx.timings,
      silentReply,
      ...(ctx.workflowSuggestion ? { workflowSuggestion: ctx.workflowSuggestion } : {}),
      ...(ctx.opts.includeSessionFile ? { sessionFile: ctx.sessionRecorder.filePath } : {}),
    };

}

module.exports = { finalizeChatRunPhase, usedKnowledgeIds };
