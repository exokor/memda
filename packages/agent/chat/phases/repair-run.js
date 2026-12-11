'use strict';

// Extracted from chat.js: one bounded phase with explicit value/state inputs.
async function repairChatRunPhase(ctx) {
    const needsCodeReviewRepair = ctx.codeReviewContextBlock
      && (ctx.looksLikePrematureCodeReviewReply(ctx.runState.finalText)
        || ctx.looksLikeContradictoryCleanReviewReply(ctx.runState.finalText, ctx.codeReviewContextBlock));
    if (needsCodeReviewRepair) {
      try {
        console.log('[chat] Invalid code-review reply detected; forcing final review follow-up');
        ctx.resetFinalizationTimeout();
        const repairStart = Date.now();
        const repairMessages = [
          ...ctx.messages,
          { role: 'assistant', content: ctx.runState.finalText },
          {
            role: 'user',
            content: 'You already have the git status and diff in the system context. Do not say you will inspect anything. Produce the final code review now with findings ordered by severity, file references, and test gaps.',
          },
        ];
        const repairResponse = await ctx.runState.provider.chat({
          model: ctx.runState.selectedModel,
          maxTokens: 2048,
          system: ctx.systemPrompt,
          messages: repairMessages,
          tools: [],
          ...ctx.resolveCurrentReasoningOptions(ctx.runState.provider, ctx.runState.selectedModel),
          promptCache: true,
          signal: ctx.runState.controller.signal,
        });
        if (repairResponse.usage) {
          ctx.noteUsageTotals(repairResponse.usage);
          await ctx.recordUsageLedger(repairResponse, 'code_review_repair', { repair: 'code_review' });
        }
        ctx.timings.repairMs += Date.now() - repairStart;
        if (!ctx.runState.usedModel) { ctx.runState.usedModel = repairResponse.model; ctx.runState.usedProvider = repairResponse.provider; }
        if (repairResponse.content
            && !ctx.looksLikePrematureCodeReviewReply(repairResponse.content)
            && !ctx.looksLikeContradictoryCleanReviewReply(repairResponse.content, ctx.codeReviewContextBlock)) {
          ctx.runState.finalText = repairResponse.content;
          ctx.runState.lastTurnText = repairResponse.content;
          ctx.runState.finalResponseMeta = {
            model: repairResponse.model || ctx.runState.selectedModel,
            provider: repairResponse.provider || ctx.runState.usedProvider || ctx.targetProviderType,
            usage: repairResponse.usage || null,
            stopReason: repairResponse.stopReason || null,
            repair: true,
          };
        }
      } catch (repairErr) {
        if (ctx._isUserCancellation(ctx.opts, repairErr)) throw ctx._cancelledError();
        ctx.timings.repairMs = ctx.timings.repairMs || 0;
        console.error('[chat] Code-review repair call failed:', repairErr.message);
        try {
          const decorated = ctx.decorateProviderError(repairErr, {
            ...ctx.primaryProviderErrorContext(ctx.runState.usedProvider || ctx.targetProviderType || ctx.getDefaultProviderType(), ctx.runState.selectedModel),
          });
          await ctx.writeBrain('recordProviderFailureAlert', [decorated.providerError]);
        } catch (recordError) {
          ctx.errorSink.report('chat', 'provider-failure-alert', recordError, {
            phase: 'code-review-repair',
          });
        }
      }
    }

    const hadToolResultTurns = ctx.messages.length > ctx.initialHistoryMessageCount + 1;
    if (hadToolResultTurns && ctx.hasPrematureToolControlText(null, ctx.runState.finalText)) {
      let repairFailed = false;
      try {
        console.log('[chat] Premature post-tool reply detected; forcing final answer follow-up');
        ctx.resetFinalizationTimeout();
        const repairStart = Date.now();
        const repairResponse = await ctx.runState.provider.chat({
          model: ctx.runState.selectedModel,
          maxTokens: 2048,
          system: ctx.systemPrompt,
          messages: [
            ...ctx.messages,
            { role: 'assistant', content: ctx.runState.finalText },
            {
              role: 'user',
              content: 'You have already run tools and their results are in the conversation. Do not say you will inspect, check, search, get more details, start a new phase, launch a build, ask the user to choose A/B/C, or emit tool markup as text. Use the available tool results to answer the original request now. If the results are insufficient, state the specific missing information and the next exact action.',
            },
          ],
          tools: [],
          ...ctx.resolveCurrentReasoningOptions(ctx.runState.provider, ctx.runState.selectedModel),
          promptCache: true,
          signal: ctx.runState.controller.signal,
        });
        if (repairResponse.usage) {
          ctx.noteUsageTotals(repairResponse.usage);
          await ctx.recordUsageLedger(repairResponse, 'post_tool_repair', { repair: 'tool_followup' });
        }
        ctx.timings.repairMs += Date.now() - repairStart;
        if (!ctx.runState.usedModel) { ctx.runState.usedModel = repairResponse.model; ctx.runState.usedProvider = repairResponse.provider; }
        const repairedTextResponse = ctx.extractTextToolCalls(repairResponse);
        const repairedText = repairedTextResponse.content || '';
        if (repairedText && !ctx.hasPrematureToolControlText(repairedTextResponse, repairedText)) {
          ctx.runState.finalText = repairedText;
          ctx.runState.lastTurnText = repairedText;
          ctx.runState.finalResponseMeta = {
            model: repairResponse.model || ctx.runState.selectedModel,
            provider: repairResponse.provider || ctx.runState.usedProvider || ctx.targetProviderType,
            usage: repairResponse.usage || null,
            stopReason: repairResponse.stopReason || null,
            repair: 'tool_followup',
          };
        } else if (repairResponse.content && ctx.hasPrematureToolControlText(repairedTextResponse, repairedText)) {
          repairFailed = true;
        }
      } catch (repairErr) {
        if (ctx._isUserCancellation(ctx.opts, repairErr)) throw ctx._cancelledError();
        repairFailed = true;
        ctx.timings.repairMs = ctx.timings.repairMs || 0;
        console.error('[chat] Post-tool repair call failed:', repairErr.message);
        try {
          const decorated = ctx.decorateProviderError(repairErr, {
            ...ctx.primaryProviderErrorContext(ctx.runState.usedProvider || ctx.targetProviderType || ctx.getDefaultProviderType(), ctx.runState.selectedModel),
          });
          await ctx.writeBrain('recordProviderFailureAlert', [decorated.providerError]);
        } catch (recordError) {
          ctx.errorSink.report('chat', 'provider-failure-alert', recordError, {
            phase: 'post-tool-repair',
          });
        }
      }
      if (repairFailed && ctx.hasPrematureToolControlText(null, ctx.runState.finalText)) {
        const evidenceFallback = await ctx._tryEvidenceOnlyFinalization({
          provider: ctx.runState.provider,
          model: ctx.runState.selectedModel,
          originalRequest: ctx.routingMessage || ctx.message,
          toolCalls: ctx.allToolCalls,
          opts: ctx.opts,
          resetFinalizationTimeout: ctx.resetFinalizationTimeout,
          resolveCurrentReasoningOptions: ctx.resolveCurrentReasoningOptions,
          getSignal: () => ctx.runState.controller.signal,
        });
        const fallback = evidenceFallback || await ctx._tryProviderFinalizationFallback({
          messages: ctx.messages,
          systemPrompt: ctx.systemPrompt,
          attemptedRoutes: ctx.attemptedRoutes,
          providerAvailability: ctx.providerAvailability,
          opts: ctx.opts,
          taskType: ctx.opts.taskType || 'chat',
          resetFinalizationTimeout: ctx.resetFinalizationTimeout,
          resolveCurrentReasoningOptions: ctx.resolveCurrentReasoningOptions,
          getSignal: () => ctx.runState.controller.signal,
          fromProvider: ctx.runState.usedProvider || ctx.targetProviderType,
          fromModel: ctx.runState.usedModel || ctx.runState.selectedModel,
          failureReason: 'protocol_or_progress_reply',
          fromWasEmpty: false,
          onProgress: ctx.onProgress,
        });
        if (fallback) {
          ctx.runState.finalText = fallback.text;
          ctx.runState.lastTurnText = ctx.runState.finalText;
          if (fallback.response?.usage) {
            ctx.noteUsageTotals(fallback.response.usage);
            await ctx.recordUsageLedger(fallback.response, evidenceFallback ? 'tool_followup_evidence_only' : 'tool_followup_provider_fallback', {
              fallback: true,
              repair: evidenceFallback ? 'tool_followup_evidence_only' : 'tool_followup_provider_fallback',
              provider: fallback.meta?.provider || null,
              model: fallback.meta?.model || null,
            });
          }
          ctx.runState.usedModel = fallback.meta.model || ctx.runState.usedModel;
          ctx.runState.usedProvider = fallback.meta.provider || ctx.runState.usedProvider;
          ctx.runState.finalResponseMeta = {
            ...(ctx.runState.finalResponseMeta || {}),
            ...fallback.meta,
            repair: evidenceFallback ? 'tool_followup_evidence_only' : 'tool_followup_provider_fallback',
          };
        } else {
          ctx.runState.finalText = ctx._postToolFinalizationFailureReply(ctx.finalizationOptions, ctx.allToolCalls);
          ctx.runState.lastTurnText = ctx.runState.finalText;
          ctx.runState.finalResponseMeta = {
            ...(ctx.runState.finalResponseMeta || {}),
            repair: 'tool_followup_failed',
            finalizationFailed: true,
          };
        }
      }
    }

    // If no text was produced after tool calls, make one more no-tools call to
    // synthesize the answer. Tool-call turns are intermediate state, not final.
    if (!ctx.runState.finalText.trim() && hadToolResultTurns) {
      try {
        ctx.resetFinalizationTimeout();
        let summaryProviderFallback = null;
        const summaryResponse = await ctx.runState.provider.chat({
          model: ctx.runState.selectedModel,
          maxTokens: 1024,
          system: ctx.systemPrompt,
          messages: [
            ...ctx.messages,
            {
              role: 'user',
              content: 'You have already run tools and their results are in the conversation. Tools are now disabled. Answer the original request directly using those results. If the results are insufficient, state the exact missing information.',
            },
          ],
          tools: [],
          thinking: 'disabled',
          promptCache: true,
          signal: ctx.runState.controller.signal,
        });
        if (summaryResponse.usage) {
          ctx.noteUsageTotals(summaryResponse.usage);
          await ctx.recordUsageLedger(summaryResponse, 'summary_fallback', { repair: 'summary' });
        }
        const summaryTextResponse = ctx.extractTextToolCalls(summaryResponse);
        const summaryText = summaryTextResponse.content || '';
        if (summaryText && !ctx.hasPrematureToolControlText(summaryTextResponse, summaryText)) {
          ctx.runState.finalText = summaryText;
        } else {
          console.warn('[chat] Summary fallback returned progress/tool-control text; trying evidence-only finalization');
          const evidenceFallback = await ctx._tryEvidenceOnlyFinalization({
            provider: ctx.runState.provider,
            model: ctx.runState.selectedModel,
            originalRequest: ctx.routingMessage || ctx.message,
            toolCalls: ctx.allToolCalls,
            opts: ctx.opts,
            resetFinalizationTimeout: ctx.resetFinalizationTimeout,
            resolveCurrentReasoningOptions: ctx.resolveCurrentReasoningOptions,
            getSignal: () => ctx.runState.controller.signal,
          });
          const fallback = evidenceFallback || await ctx._tryProviderFinalizationFallback({
            messages: ctx.messages,
            systemPrompt: ctx.systemPrompt,
            attemptedRoutes: ctx.attemptedRoutes,
            providerAvailability: ctx.providerAvailability,
            opts: ctx.opts,
            taskType: ctx.opts.taskType || 'chat',
            resetFinalizationTimeout: ctx.resetFinalizationTimeout,
            resolveCurrentReasoningOptions: ctx.resolveCurrentReasoningOptions,
            getSignal: () => ctx.runState.controller.signal,
            fromProvider: ctx.runState.usedProvider || ctx.targetProviderType,
            fromModel: ctx.runState.usedModel || ctx.runState.selectedModel,
            failureReason: 'summary_finalization_failed',
            fromWasEmpty: !String(summaryText || '').trim(),
            onProgress: ctx.onProgress,
          });
          if (fallback) {
            summaryProviderFallback = fallback;
            ctx.runState.finalText = fallback.text;
            if (fallback.response?.usage) {
              ctx.noteUsageTotals(fallback.response.usage);
              await ctx.recordUsageLedger(fallback.response, evidenceFallback ? 'summary_evidence_only' : 'summary_provider_fallback', {
                fallback: true,
                repair: evidenceFallback ? 'summary_evidence_only' : 'summary_provider_fallback',
                provider: fallback.meta?.provider || null,
                model: fallback.meta?.model || null,
              });
            }
            ctx.runState.usedModel = fallback.meta.model || ctx.runState.usedModel;
            ctx.runState.usedProvider = fallback.meta.provider || ctx.runState.usedProvider;
          } else {
            ctx.runState.finalText = ctx._postToolFinalizationFailureReply(ctx.finalizationOptions, ctx.allToolCalls);
          }
        }
        ctx.runState.lastTurnText = ctx.runState.finalText;
        const summaryFailed = !(summaryText && !ctx.hasPrematureToolControlText(summaryTextResponse, summaryText));
        ctx.runState.finalResponseMeta = summaryProviderFallback
          ? {
            ...summaryProviderFallback.meta,
            summaryFallback: true,
            summaryProviderFailed: true,
          }
          : {
            model: summaryResponse.model || ctx.runState.selectedModel,
            provider: summaryResponse.provider || ctx.runState.usedProvider || ctx.targetProviderType,
            usage: summaryResponse.usage || null,
            stopReason: summaryResponse.stopReason || null,
            summaryFallback: true,
            ...(summaryFailed ? { finalizationFailed: true } : {}),
          };
      } catch (summaryErr) {
        if (ctx._isUserCancellation(ctx.opts, summaryErr)) throw ctx._cancelledError();
        console.error('[chat] Summary call failed:', summaryErr.message);
        let summaryProviderError = null;
        try {
          const decorated = ctx.decorateProviderError(summaryErr, {
            ...ctx.primaryProviderErrorContext(ctx.runState.usedProvider || ctx.targetProviderType || ctx.getDefaultProviderType(), ctx.runState.selectedModel),
          });
          summaryProviderError = decorated.providerError;
          await ctx.writeBrain('recordProviderFailureAlert', [summaryProviderError]);
        } catch (recordError) {
          ctx.errorSink.report('chat', 'provider-failure-alert', recordError, {
            phase: 'summary',
          });
        }
        // Keep the final message human-readable; raw tool output remains in the activity stream.
        const lastToolResults = ctx.messages.filter(m => m.role === 'user' && Array.isArray(m.content))
          .pop()?.content?.map(r => {
            try { const parsed = JSON.parse(r.content); return JSON.stringify(parsed, null, 2); } catch { return r.content; }
          }).join('\n');
        const summaryFailureText = summaryProviderError
          ? `${summaryProviderError.title}: ${summaryProviderError.userMessage}`
          : `Summary generation failed: ${summaryErr.message}`;
        const evidenceFallback = ctx.allToolCalls.length > 0
          ? await ctx._tryEvidenceOnlyFinalization({
            provider: ctx.runState.provider,
            model: ctx.runState.selectedModel,
            originalRequest: ctx.routingMessage || ctx.message,
            toolCalls: ctx.allToolCalls,
            opts: ctx.opts,
            resetFinalizationTimeout: ctx.resetFinalizationTimeout,
            resolveCurrentReasoningOptions: ctx.resolveCurrentReasoningOptions,
            getSignal: () => ctx.runState.controller.signal,
          })
          : null;
        const fallback = evidenceFallback || (ctx.allToolCalls.length > 0
          ? await ctx._tryProviderFinalizationFallback({
            messages: ctx.messages,
            systemPrompt: ctx.systemPrompt,
            attemptedRoutes: ctx.attemptedRoutes,
            providerAvailability: ctx.providerAvailability,
            opts: ctx.opts,
            taskType: ctx.opts.taskType || 'chat',
            resetFinalizationTimeout: ctx.resetFinalizationTimeout,
            resolveCurrentReasoningOptions: ctx.resolveCurrentReasoningOptions,
            getSignal: () => ctx.runState.controller.signal,
            fromProvider: ctx.runState.usedProvider || ctx.targetProviderType,
            fromModel: ctx.runState.usedModel || ctx.runState.selectedModel,
            failureReason: 'summary_provider_error',
            fromWasEmpty: false,
            onProgress: ctx.onProgress,
          })
          : null);
        if (fallback) {
          ctx.runState.finalText = fallback.text;
          ctx.runState.lastTurnText = ctx.runState.finalText;
          if (fallback.response?.usage) {
            ctx.noteUsageTotals(fallback.response.usage);
            await ctx.recordUsageLedger(fallback.response, evidenceFallback ? 'summary_error_evidence_only' : 'summary_error_provider_fallback', {
              fallback: true,
              repair: evidenceFallback ? 'summary_error_evidence_only' : 'summary_error_provider_fallback',
              provider: fallback.meta?.provider || null,
              model: fallback.meta?.model || null,
            });
          }
          ctx.runState.usedModel = fallback.meta.model || ctx.runState.usedModel;
          ctx.runState.usedProvider = fallback.meta.provider || ctx.runState.usedProvider;
          ctx.runState.finalResponseMeta = {
            ...(ctx.runState.finalResponseMeta || {}),
            ...fallback.meta,
            summaryFallback: true,
            summaryProviderFailed: true,
          };
        } else if (summaryProviderError && ctx.allToolCalls.length > 0) {
          ctx.runState.finalText = ctx._postToolSummaryFailureReply(summaryProviderError, ctx.allToolCalls);
          ctx.runState.finalResponseMeta = {
            ...(ctx.runState.finalResponseMeta || {}),
            model: ctx.runState.selectedModel,
            provider: ctx.runState.usedProvider || ctx.targetProviderType,
            stopReason: summaryProviderError.type || 'error',
            summaryFallback: true,
            finalizationFailed: true,
          };
        } else if (lastToolResults) {
          ctx.runState.finalText = summaryFailureText + '\n\nHere are the raw tool results:\n\n```\n' + lastToolResults.slice(0, 3000) + '\n```';
        } else {
          ctx.runState.finalText = summaryFailureText;
        }
      }
    }

    const preFinalizationText = (ctx.runState.finalText || '')
      .replace(/<thinking>[\s\S]*?<\/thinking>\s*/g, '')
      .trim();
    if (ctx._isEmptyOrGarbage({
      reply: preFinalizationText,
      toolCalls: ctx.allToolCalls,
      stopReason: ctx.runState.finalResponseMeta?.stopReason || null,
      silentReply: false,
    })) {
      const fallback = await ctx._tryProviderFinalizationFallback({
        messages: ctx.messages,
        systemPrompt: ctx.systemPrompt,
        attemptedRoutes: ctx.attemptedRoutes,
        providerAvailability: ctx.providerAvailability,
        opts: ctx.opts,
        taskType: ctx.opts.taskType || 'chat',
        resetFinalizationTimeout: ctx.resetFinalizationTimeout,
        resolveCurrentReasoningOptions: ctx.resolveCurrentReasoningOptions,
        getSignal: () => ctx.runState.controller.signal,
        fromProvider: ctx.runState.usedProvider || ctx.targetProviderType,
        fromModel: ctx.runState.usedModel || ctx.runState.selectedModel,
        failureReason: 'empty_or_garbage_reply',
        fromWasEmpty: !preFinalizationText,
        onProgress: ctx.onProgress,
      });
      if (fallback) {
        ctx.runState.finalText = fallback.text;
        ctx.runState.lastTurnText = ctx.runState.finalText;
        if (fallback.response?.usage) {
          ctx.noteUsageTotals(fallback.response.usage);
          await ctx.recordUsageLedger(fallback.response, 'finalization_candidate_fallback', {
            fallback: true,
            repair: 'finalization_candidate_fallback',
            provider: fallback.meta?.provider || null,
            model: fallback.meta?.model || null,
          });
        }
        ctx.runState.usedModel = fallback.meta.model || ctx.runState.usedModel;
        ctx.runState.usedProvider = fallback.meta.provider || ctx.runState.usedProvider;
        ctx.runState.finalResponseMeta = {
          ...(ctx.runState.finalResponseMeta || {}),
          ...fallback.meta,
          repair: 'finalization_candidate_fallback',
        };
      }
    }

    // Strip any <thinking>...</thinking> blocks the model may emit (extended thinking leaking into text)
    let text = (ctx.runState.finalText || '').replace(/<thinking>[\s\S]*?<\/thinking>\s*/g, '').trim()
      || 'I completed the action but couldn\'t generate a summary. Check the setup page for API key configuration.';

    // Honesty net: if every nudge and repair stage above still left a reply
    // that ENDS on a promise to act, the turn is unfinished — say so instead
    // of presenting it as a completed answer. The tail check keeps long final
    // analyses that merely mention future work from being flagged.
    if (hadToolResultTurns
        && ctx.hasPrematureToolControlText(null, text)
        && ctx.looksLikePrematureToolFollowupReply(text.slice(-240))) {
      console.warn('[chat] Final reply still reads as an unfinished progress note after repairs — flagging the turn');
      text += '\n\n---\n⚠️ This turn stopped before finishing: the model kept replying with progress notes instead of continuing the work. Send "continue" to resume from this point.';
      ctx.runState.finalResponseMeta = { ...(ctx.runState.finalResponseMeta || {}), incompleteFinal: true };
    }

    const initialProtocolSanitization = ctx._sanitizeProtocolFinalText(text, ctx.opts, ctx.allToolCalls);
    if (initialProtocolSanitization.changed) {
      console.warn('[chat] Sanitized protocol markup from final response before post-processing');
      text = initialProtocolSanitization.text;
      ctx.runState.lastTurnText = text;
      ctx.runState.finalResponseMeta = {
        ...(ctx.runState.finalResponseMeta || {}),
        protocolFinalSanitized: true,
        ...(initialProtocolSanitization.finalizationFailed ? { finalizationFailed: true } : {}),
      };
    }

    // Self-critique: for balanced/quality tier, run a critic pass and optionally refine
    let selfCritiqueOutcome = 'skipped';
    try {
      const { shouldSelfCritique, selfCritique: runSelfCritique } = require('../../evaluation/self-critique');
      if (shouldSelfCritique(ctx.modelSelection.modelTier)) {
        // The critic's
        // candidate set is the stored fallback list, in stored order — never
        // provider-availability's unrestricted "configured providers".
        const availableProviders = await ctx.readApi('fallbackRouteProviders').catch(() => []);
        // Only run if we have at least one registered provider (critic needs a model)
        if (availableProviders.length > 0) {
          const critiqueResult = await runSelfCritique({
            userMessage: ctx.message,
            workerResponse: text,
            workerModel: ctx.runState.usedModel,
            workerProvider: ctx.runState.usedProvider || ctx.getDefaultProviderType(),
            modelTier: ctx.modelSelection.modelTier,
            availableProviders,
            refinedAlready: false,
          });
          selfCritiqueOutcome = critiqueResult.outcome;
          if (critiqueResult.outcome === 'refined' && critiqueResult.refinedResponse) {
            const refinedProtocolSanitization = ctx._sanitizeProtocolFinalText(critiqueResult.refinedResponse, ctx.opts, ctx.allToolCalls);
            if (refinedProtocolSanitization.finalizationFailed) {
              console.warn('[chat] Self-critique refinement returned protocol/tool-control text; keeping previous final response');
            } else {
              text = refinedProtocolSanitization.text || text;
            }
            if (refinedProtocolSanitization.changed && !refinedProtocolSanitization.finalizationFailed) {
              ctx.runState.finalResponseMeta = {
                ...(ctx.runState.finalResponseMeta || {}),
                selfCritiqueProtocolSanitized: true,
              };
            }
          }
        }
      }
    } catch (critiqueErr) {
      console.error('[chat] Self-critique error:', critiqueErr.message);
    }

    const frameValidation = ctx.validateFrameAnswer(text, ctx.conversationRuntime.frame);
    if (!frameValidation.ok && !ctx.opts.disableConversationFrameRepair) {
      try {
        console.warn('[chat] Conversation frame validation failed; forcing scoped final-answer repair:', frameValidation.violations.map(v => v.code).join(','));
        ctx.resetFinalizationTimeout();
        const repairStart = Date.now();
        const frameRepairResponse = await ctx.runState.provider.chat({
          model: ctx.runState.selectedModel,
          maxTokens: Math.min(2048, Math.max(512, ctx.estimateTokens(text) + 512)),
          system: ctx.systemPrompt,
          messages: [
            ...ctx.messages,
            { role: 'assistant', content: text },
            {
              role: 'user',
              content: ctx.buildFrameRepairPrompt({
                frame: ctx.conversationRuntime.frame,
                violations: frameValidation.violations,
                originalUserMessage: ctx.message,
              }),
            },
          ],
          tools: [],
          thinking: 'disabled',
          promptCache: true,
          signal: ctx.runState.controller.signal,
        });
        if (frameRepairResponse.usage) {
          ctx.noteUsageTotals(frameRepairResponse.usage);
          await ctx.recordUsageLedger(frameRepairResponse, 'conversation_frame_repair', { repair: 'conversation_frame' });
        }
        ctx.timings.repairMs += Date.now() - repairStart;
        const frameRepairSanitization = ctx._sanitizeProtocolFinalText(frameRepairResponse.content || '', ctx.opts, ctx.allToolCalls);
        const repairedText = frameRepairSanitization.text || '';
        const repairedValidation = ctx.validateFrameAnswer(repairedText, ctx.conversationRuntime.frame);
        if (repairedText && !frameRepairSanitization.finalizationFailed && repairedValidation.ok) {
          text = repairedText;
          ctx.runState.lastTurnText = text;
          ctx.runState.finalResponseMeta = {
            ...(ctx.runState.finalResponseMeta || {}),
            model: frameRepairResponse.model || ctx.runState.selectedModel,
            provider: frameRepairResponse.provider || ctx.runState.usedProvider || ctx.targetProviderType,
            usage: frameRepairResponse.usage || ctx.runState.finalResponseMeta?.usage || null,
            stopReason: frameRepairResponse.stopReason || ctx.runState.finalResponseMeta?.stopReason || null,
            conversationFrameRepair: true,
            conversationFrameValidation: {
              ok: true,
              repairedFrom: frameValidation.violations.map(v => v.code),
            },
            ...(frameRepairSanitization.changed ? { conversationFrameRepairProtocolSanitized: true } : {}),
          };
        } else {
          console.warn('[chat] Conversation frame repair did not satisfy validation; keeping original final response');
          ctx.runState.finalResponseMeta = {
            ...(ctx.runState.finalResponseMeta || {}),
            conversationFrameValidation: {
              ok: false,
              violations: frameValidation.violations.map(v => ({ code: v.code, message: v.message })),
              repairOk: false,
              repairedViolations: repairedValidation.violations.map(v => ({ code: v.code, message: v.message })),
            },
          };
        }
      } catch (repairErr) {
        if (ctx._isUserCancellation(ctx.opts, repairErr)) throw ctx._cancelledError();
        console.error('[chat] Conversation frame repair call failed:', repairErr.message);
        ctx.runState.finalResponseMeta = {
          ...(ctx.runState.finalResponseMeta || {}),
          conversationFrameValidation: {
            ok: false,
            violations: frameValidation.violations.map(v => ({ code: v.code, message: v.message })),
            repairError: repairErr.message,
          },
        };
      }
    } else {
      ctx.runState.finalResponseMeta = {
        ...(ctx.runState.finalResponseMeta || {}),
        conversationFrameValidation: {
          ok: true,
          validators: ctx.conversationRuntime.validators,
        },
      };
    }

    const languageMismatch = ctx.detectResponseLanguageMismatch(ctx.message, text);
    if (languageMismatch && !ctx.opts.disableLanguageRepair) {
      try {
        console.log('[chat] Response language mismatch detected; forcing language-only rewrite');
        ctx.resetFinalizationTimeout();
        const repairStart = Date.now();
        const languageRepairResponse = await ctx.runState.provider.chat({
          model: ctx.runState.selectedModel,
          maxTokens: Math.min(2048, Math.max(512, ctx.estimateTokens(text) + 256)),
          system: ctx.systemPrompt,
          messages: [
            ...ctx.messages,
            { role: 'assistant', content: text },
            { role: 'user', content: ctx.buildLanguageRepairPrompt(ctx.message, languageMismatch) },
          ],
          tools: [],
          thinking: 'disabled',
          promptCache: true,
          signal: ctx.runState.controller.signal,
        });
        if (languageRepairResponse.usage) {
          ctx.noteUsageTotals(languageRepairResponse.usage);
          await ctx.recordUsageLedger(languageRepairResponse, 'language_repair', { repair: 'language' });
        }
        ctx.timings.repairMs += Date.now() - repairStart;
        const languageRepairSanitization = ctx._sanitizeProtocolFinalText(languageRepairResponse.content || '', ctx.opts, ctx.allToolCalls);
        if (languageRepairSanitization.finalizationFailed) {
          console.warn('[chat] Language repair returned protocol/tool-control text; keeping previous final response');
        } else if (languageRepairSanitization.text
            && !ctx.detectResponseLanguageMismatch(ctx.message, languageRepairSanitization.text)) {
          text = languageRepairSanitization.text;
          ctx.runState.lastTurnText = text;
          ctx.runState.finalResponseMeta = {
            ...(ctx.runState.finalResponseMeta || {}),
            model: languageRepairResponse.model || ctx.runState.selectedModel,
            provider: languageRepairResponse.provider || ctx.runState.usedProvider || ctx.targetProviderType,
            usage: languageRepairResponse.usage || ctx.runState.finalResponseMeta?.usage || null,
            stopReason: languageRepairResponse.stopReason || ctx.runState.finalResponseMeta?.stopReason || null,
            languageRepair: true,
            ...(languageRepairSanitization.changed ? { languageRepairProtocolSanitized: true } : {}),
          };
        }
      } catch (repairErr) {
        if (ctx._isUserCancellation(ctx.opts, repairErr)) throw ctx._cancelledError();
        ctx.timings.repairMs = ctx.timings.repairMs || 0;
        console.error('[chat] Language repair call failed:', repairErr.message);
      }
    }

    const artifactValidation = ctx.validateArtifactAnswer(text, ctx.artifactContext);
    if (!artifactValidation.ok && !ctx.opts.disableArtifactRepair) {
      try {
        console.warn('[chat] Artifact edit validation failed; forcing scoped artifact repair:', artifactValidation.violations.map(v => v.code).join(','));
        ctx.resetFinalizationTimeout();
        const repairStart = Date.now();
        const artifactRepairResponse = await ctx.runState.provider.chat({
          model: ctx.runState.selectedModel,
          maxTokens: Math.min(4096, Math.max(768, ctx.estimateTokens(ctx.artifactContext.source || '') + 512)),
          system: ctx.systemPrompt,
          messages: [
            ...ctx.messages,
            { role: 'assistant', content: text },
            {
              role: 'user',
              content: ctx.buildArtifactRepairPrompt({
                context: ctx.artifactContext,
                violations: artifactValidation.violations,
              }),
            },
          ],
          tools: [],
          thinking: 'disabled',
          promptCache: true,
          signal: ctx.runState.controller.signal,
        });
        if (artifactRepairResponse.usage) {
          ctx.noteUsageTotals(artifactRepairResponse.usage);
          await ctx.recordUsageLedger(artifactRepairResponse, 'artifact_repair', { repair: 'artifact_edit' });
        }
        ctx.timings.repairMs += Date.now() - repairStart;
        const artifactRepairSanitization = ctx._sanitizeProtocolFinalText(artifactRepairResponse.content || '', ctx.opts, ctx.allToolCalls);
        const repairedText = artifactRepairSanitization.text || '';
        const repairedValidation = ctx.validateArtifactAnswer(repairedText, ctx.artifactContext);
        if (repairedText && !artifactRepairSanitization.finalizationFailed && repairedValidation.ok) {
          text = repairedText;
          ctx.runState.lastTurnText = text;
          ctx.runState.finalResponseMeta = {
            ...(ctx.runState.finalResponseMeta || {}),
            model: artifactRepairResponse.model || ctx.runState.selectedModel,
            provider: artifactRepairResponse.provider || ctx.runState.usedProvider || ctx.targetProviderType,
            usage: artifactRepairResponse.usage || ctx.runState.finalResponseMeta?.usage || null,
            stopReason: artifactRepairResponse.stopReason || ctx.runState.finalResponseMeta?.stopReason || null,
            artifactRepair: true,
            artifactValidation: { ok: true, repairedFrom: artifactValidation.violations.map(v => v.code) },
            ...(artifactRepairSanitization.changed ? { artifactRepairProtocolSanitized: true } : {}),
          };
        } else {
          ctx.runState.finalResponseMeta = {
            ...(ctx.runState.finalResponseMeta || {}),
            artifactValidation: {
              ok: false,
              violations: artifactValidation.violations.map(v => ({ code: v.code, message: v.message })),
              repairOk: false,
              repairedViolations: repairedValidation.violations.map(v => ({ code: v.code, message: v.message })),
            },
          };
        }
      } catch (repairErr) {
        if (ctx._isUserCancellation(ctx.opts, repairErr)) throw ctx._cancelledError();
        ctx.timings.repairMs = ctx.timings.repairMs || 0;
        console.error('[chat] Artifact repair call failed:', repairErr.message);
        ctx.runState.finalResponseMeta = {
          ...(ctx.runState.finalResponseMeta || {}),
          artifactValidation: {
            ok: false,
            violations: artifactValidation.violations.map(v => ({ code: v.code, message: v.message })),
            repairError: repairErr.message,
          },
        };
      }
    } else if (ctx.artifactContext) {
      ctx.runState.finalResponseMeta = {
        ...(ctx.runState.finalResponseMeta || {}),
        artifactValidation: { ok: true },
      };
    }

    const finalProtocolSanitization = ctx._sanitizeProtocolFinalText(text, ctx.opts, ctx.allToolCalls);
    if (finalProtocolSanitization.changed) {
      console.warn('[chat] Sanitized protocol markup from final response before persistence');
      text = finalProtocolSanitization.text;
      ctx.runState.lastTurnText = text;
      ctx.runState.finalResponseMeta = {
        ...(ctx.runState.finalResponseMeta || {}),
        protocolFinalSanitized: true,
        ...(finalProtocolSanitization.finalizationFailed ? { finalizationFailed: true } : {}),
      };
    }

    const finalLocalPreviewClaim = ctx.analyzeLocalPreviewClaims(text, ctx.allToolCalls);
    if (finalLocalPreviewClaim.hasPositiveClaim && !finalLocalPreviewClaim.ok) {
      console.warn('[chat] Blocking unsupported local preview claim before persistence');
      text = ctx.buildUnsupportedLocalPreviewReply(finalLocalPreviewClaim);
      ctx.runState.lastTurnText = text;
      ctx.runState.finalResponseMeta = {
        ...(ctx.runState.finalResponseMeta || {}),
        localPreviewClaimBlocked: true,
        unsupportedLocalPreviewUrls: finalLocalPreviewClaim.unsupportedUrls.map((url) => url.raw),
      };
    }


  return { text, selfCritiqueOutcome };

}

module.exports = { repairChatRunPhase };
