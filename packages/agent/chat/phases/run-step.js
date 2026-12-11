'use strict';
const { isAttempted, markAttempted } = require('../attempted-routes');

// Extracted verbatim from chat.js's `chat` function
// — this was the inline `runStep` callback passed to
// `chatLoopEngine.runLoop({ ... })` (a packages/agent/runtime/turn-engine.js
// TurnEngine). TurnEngine invokes runStep once per turn, sequentially,
// awaiting full completion before ever invoking it again for the next turn
// — never concurrently. No statement was reordered and no local was
// renamed; every bare reference to one of the names below became
// `ctx.<name>` via an AST-based codemod (acorn, free-variable analysis —
// same technique as coding/loop/run-step.js's extraction).
//
// Immutable services and per-run values are threaded directly through ctx.
// The 17 fields that the provider step and sibling finalizers both mutate live
// on ctx.state, a normal plain object created by chat/run-state.js. This keeps
// one explicit authority without getter/setter aliases or closure-backed cells.
//
// (`messages`, `timings`, `allToolCalls` and other free vars that are
// mutated only via method calls or property writes — never reassigned by
// bare identifier — are threaded as plain values: object/array identity is
// shared through the plain reference, so no accessor is needed for those.)
async function runStepPhase(ctx, { turnIndex: turn, control, signal: stepSignal }) {
      if (ctx.opts.abortSignal?.aborted) {
        clearTimeout(ctx.state.timeout);
        throw new Error('Cancelled');
      }
      // Per-message timeout guardrail
      if (Date.now() > ctx.state.messageDeadline) {
        // The message wall-clock deadline is the 'timeout' stop reason.
        ctx.state.stopReason = 'timeout';
        await ctx.summarizeTimedOutChat();
        return control.stop();
      }
      ctx.state.lastTurn = turn;
      const turnStart = Date.now();
      ctx.onProgress({ type: 'thinking', turn });

      // Check if context needs compaction before calling Claude
      const systemTokens = ctx.estimateTokens(ctx.systemPrompt);
      if (ctx.shouldCompact(ctx.messages, systemTokens, ctx.chatContextWindow, ctx.lastChatUsage, {
        provider: ctx.state.usedProvider || ctx.targetProviderType,
        model: ctx.state.usedModel || ctx.state.selectedModel,
      })) {
        console.log('[chat] Context approaching limit — compacting...');
        try {
          const { messages: compacted, summary } = await ctx.compactMessages(ctx.messages, ctx.state.provider, {
            model: ctx.state.selectedModel,
            provider: ctx.state.provider.type || ctx.targetProviderType,
            contextWindow: ctx.chatContextWindow,
            sessionId: ctx.sessionId,
            cwd: ctx.effectiveCwd || ctx.opts.cwd || process.cwd(),
          });
          ctx.messages.length = 0;
          ctx.messages.push(...compacted);
          await ctx.writeBrain('upsertSession', [{
            id: ctx.sessionId, channel: ctx.channel, summary,
            turn_count: turn,
            token_estimate: ctx.estimateMessagesTokens(compacted),
          }]);
          const generation = await ctx.writeBrain('appendConversationContextGeneration', [{
            session_id: ctx.sessionId,
            reason: 'automatic',
            summary,
            token_count: ctx.estimateMessagesTokens(compacted),
          }]);
          ctx.state._contextGeneration = generation.generation;
          ctx.state._attemptContextMessages = JSON.parse(JSON.stringify(compacted));
          console.log('[chat] Compaction complete, messages:', ctx.messages.length);
        } catch (compactErr) {
          console.error('[chat] Compaction failed, continuing with full context:', compactErr.message);
        }
      }

      ctx.resetTurnTimeout();
      const toolsForTurn = await (async () => {
        if (ctx.codeReviewFastPath || ctx.state.forceFinalNoTools) return [];
        const registryTools = await ctx.getRuntimeToolDefinitions(ctx.chatToolRegistry, ctx.memdaRuntimeProfile, {
          ...ctx.chatToolContextBase,
          provider: ctx.state.usedProvider || ctx.targetProviderType,
          model: ctx.state.selectedModel,
        });
        let tools = ctx.opts.allowedTools ? registryTools.filter(t => ctx.opts.allowedTools.includes(t.name)) : registryTools;
        tools = ctx.filterToolsForIntent(tools, ctx.intent);
        if (ctx.channel === 'task' || ctx.channel === 'eval') tools = tools.filter(t => !ctx.TASK_CHANNEL_EXCLUDE.has(t.name));
        return tools;
      })();
      const runtimePromptManifest = ctx.buildRuntimePromptManifest({
        runtimeProfile: ctx.memdaRuntimeProfile,
        systemPrompt: ctx.systemPrompt,
        userTask: ctx.message,
        messages: ctx.messages,
        tools: toolsForTurn,
        provider: ctx.state.usedProvider || ctx.targetProviderType,
        model: ctx.state.selectedModel,
        metadata: { channel: ctx.channel, turn },
      });
      try {
        ctx._telemetry.track('prompt_manifest', {
          runtime_profile: ctx.memdaRuntimeProfile.profileId,
          stable_sections: runtimePromptManifest.stableSectionCount,
          dynamic_sections: runtimePromptManifest.dynamicSectionCount,
          token_estimate: runtimePromptManifest.tokenEstimate,
        });
      } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
      const primaryRetries = (ctx._allowChatProviderFallback(ctx.opts)
        && ctx._allowCrossProviderFallbackForTurn({
          opts: ctx.opts,
          memdaCodingMode: ctx.memdaCodingMode,
          provider: ctx.state.provider,
          model: ctx.state.selectedModel,
        })
        && (await ctx._listChatFallbackRows({ attemptedRoutes: ctx.attemptedRoutes, providerAvailability: ctx.providerAvailability, taskType: ctx.opts.taskType || 'chat' })).length > 0)
        ? 0
        : 2;
      // Unified with coding mode: chat gets the 8k floor so longer
      // tool-result syntheses aren't truncated mid-answer. DeepSeek's 16k
      // ceiling stays gated on coding mode because it's tied to the
      // reasoning_content protocol the coding loop relies on.
      const maxTokensForTurn = ctx.codeReviewFastPath
        ? 2048
        : (ctx.memdaCodingMode && (ctx.state.provider.type || ctx.targetProviderType) === 'deepseek'
          ? 16384
          : 8192);
      let response;
      try {
        response = await ctx.runProviderTurn({
          providerForTurn: ctx.state.provider,
          modelForTurn: ctx.state.selectedModel,
          toolsForTurn,
          maxTokensForTurn,
          retries: primaryRetries,
          turnIndex: turn,
          signal: ctx.providerSignalForStep(stepSignal),
        }); // Fast-fail automatic routing when another provider can handle fallback.
      } catch (llmErr) {
        if (ctx._isUserCancellation(ctx.opts, llmErr)) throw ctx._cancelledError();
        // Track provider health — failed LLM call
        try {
          const provType = ctx.state.usedProvider || ctx.targetProviderType || ctx.getDefaultProviderType();
          const registeredProv = ctx.providerAvailability.getConfiguredProviders().find(p => p.providerType === provType);
          if (registeredProv) ctx.providerAvailability.recordFailure(registeredProv.providerId, llmErr.message);
        } catch (recordError) {
          ctx.errorSink.report('chat', 'circuit-breaker-record-failure', recordError, {
            provider: ctx.state.usedProvider || ctx.targetProviderType || null,
          });
        }
        const decorated = ctx.decorateProviderError(llmErr, {
          ...ctx.primaryProviderErrorContext(ctx.state.usedProvider || ctx.targetProviderType || ctx.getDefaultProviderType(), ctx.state.selectedModel),
        });
        const allowCrossProviderFallback = ctx._allowCrossProviderFallbackForTurn({
          opts: ctx.opts,
          memdaCodingMode: ctx.memdaCodingMode,
          provider: ctx.state.provider,
          model: ctx.state.selectedModel,
        });
        const fallbacks = allowCrossProviderFallback
          ? (await ctx._listChatProviderFallbacks({
            attemptedRoutes: ctx.attemptedRoutes,
            providerError: decorated.providerError,
            taskType: ctx.opts.taskType || 'chat',
            opts: ctx.opts,
            providerAvailability: ctx.providerAvailability,
          }) || [])
          : [];
        if (fallbacks.length > 0) {
          await ctx.writeBrain('recordProviderFailureAlert', [decorated.providerError]);
          let fallbackSucceeded = false;
          let lastFallbackDecorated = null;
          for (const fallback of fallbacks) {
            if (isAttempted(ctx.attemptedRoutes, { providerId: fallback.providerId, type: fallback.providerType })) continue;
            const failedProvider = decorated.providerError.provider || ctx.targetProviderType;
            const failedModel = decorated.providerError.model || ctx.state.selectedModel;
            ctx.state.provider = ctx.withStablePromptCacheSession(ctx.withProviderMessageGuard(fallback.provider), ctx.sessionId);
            ctx.state.selectedModel = fallback.model;
            ctx.state.usedProvider = fallback.provider.type || fallback.providerType;
            markAttempted(ctx.attemptedRoutes, { providerId: fallback.providerId, types: [fallback.providerType, fallback.provider?.type] });
            ctx.emitActiveModelProgress({
              provider: ctx.state.usedProvider,
              model: ctx.state.selectedModel,
              providerId: fallback.providerId || null,
              reason: decorated.providerError.type || 'provider_fallback',
              fallback: true,
              fromProvider: failedProvider,
              fromModel: failedModel,
            });
            try {
              ctx._telemetry.track('chat_provider_failover', {
                from_provider: failedProvider,
                from_model: failedModel,
                to_provider: fallback.providerType,
                to_model: fallback.model,
                reason: decorated.providerError.type,
              });
            } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
            try {
              ctx.resetTurnTimeout(Math.min(ctx.FINALIZATION_TIMEOUT_MS, ctx.MESSAGE_TIMEOUT_MS));
              response = await ctx.runProviderTurn({
                providerForTurn: ctx.state.provider,
                modelForTurn: ctx.state.selectedModel,
                toolsForTurn,
                maxTokensForTurn,
                retries: 0,
                turnIndex: turn,
                signal: ctx.providerSignalForStep(stepSignal),
              });
              try {
                if (fallback.providerId) ctx.providerAvailability.recordSuccess(fallback.providerId);
              } catch (recordError) {
                ctx.errorSink.report('chat', 'circuit-breaker-record-success', recordError, {
                  provider_id: fallback.providerId,
                });
              }
              fallbackSucceeded = true;
              break;
            } catch (fallbackErr) {
              if (ctx._isUserCancellation(ctx.opts, fallbackErr)) throw ctx._cancelledError();
              try {
                if (fallback.providerId) ctx.providerAvailability.recordFailure(fallback.providerId, fallbackErr.message);
              } catch (recordError) {
                ctx.errorSink.report('chat', 'circuit-breaker-record-failure', recordError, {
                  provider_id: fallback.providerId,
                });
              }
              const fallbackDecorated = ctx.decorateProviderError(fallbackErr, {
                provider: fallback.providerType,
                model: fallback.model,
                providerId: fallback.providerId || null,
              });
              lastFallbackDecorated = fallbackDecorated;
              await ctx.writeBrain('recordProviderFailureAlert', [fallbackDecorated.providerError]);
              console.warn('[chat] Provider fallback failed, trying next candidate:', fallback.providerType, fallbackDecorated.providerError.type);
            }
          }
          if (!fallbackSucceeded) {
            const terminalError = lastFallbackDecorated || decorated;
            if (ctx.allToolCalls.length > 0) {
              ctx.state.finalText = ctx._isProviderTimeout(terminalError.providerError)
                ? ctx._postToolTimeoutReply(terminalError.providerError, ctx.allToolCalls)
                : ctx._postToolSummaryFailureReply(terminalError.providerError, ctx.allToolCalls);
              ctx.state.lastTurnText = ctx.state.finalText;
              ctx.state.usedModel = ctx.state.usedModel || terminalError.providerError.model || ctx.state.selectedModel;
              ctx.state.usedProvider = ctx.state.usedProvider || terminalError.providerError.provider || ctx.targetProviderType;
              ctx.state.finalResponseMeta = {
                model: ctx.state.usedModel,
                provider: ctx.state.usedProvider,
                usage: null,
                stopReason: terminalError.providerError.type || 'error',
                finalizationFailed: true,
              };
              console.warn('[chat] Provider failed after tool results; persisting incomplete answer instead of dropping the turn:', terminalError.providerError.type);
              return control.stop();
            }
            throw terminalError;
          }
        } else {
          await ctx.writeBrain('recordProviderFailureAlert', [decorated.providerError]);
          if (ctx.allToolCalls.length > 0) {
            ctx.state.finalText = ctx._isProviderTimeout(decorated.providerError)
              ? ctx._postToolTimeoutReply(decorated.providerError, ctx.allToolCalls)
              : ctx._postToolSummaryFailureReply(decorated.providerError, ctx.allToolCalls);
            ctx.state.lastTurnText = ctx.state.finalText;
            ctx.state.usedModel = ctx.state.usedModel || ctx.state.selectedModel;
            ctx.state.usedProvider = ctx.state.usedProvider || decorated.providerError.provider || ctx.targetProviderType;
            ctx.state.finalResponseMeta = {
              model: ctx.state.usedModel,
              provider: ctx.state.usedProvider,
              usage: null,
              stopReason: decorated.providerError.type || 'error',
              finalizationFailed: true,
            };
            console.warn('[chat] Provider failed after tool results; persisting incomplete answer instead of dropping the turn:', decorated.providerError.type);
            return control.stop();
          }
          throw decorated;
        }
      }
      const modelElapsed = Date.now() - turnStart;
      ctx.timings.modelMs += modelElapsed;
      ctx.timings.turns = turn + 1;

      if (response.textToolCallFormat) {
        ctx.warnOnTextToolCallFormatMismatch(
          response.provider || ctx.state.usedProvider || ctx.targetProviderType,
          response.model || ctx.state.selectedModel,
          response.textToolCallFormat,
        );
      }
      const textToolResponse = ctx.extractTextToolCalls(response);
      if (textToolResponse.textToolCallFormat) {
        ctx.warnOnTextToolCallFormatMismatch(
          response.provider || ctx.state.usedProvider || ctx.targetProviderType,
          response.model || ctx.state.selectedModel,
          textToolResponse.textToolCallFormat,
        );
        const allowedToolNames = new Set((Array.isArray(toolsForTurn) ? toolsForTurn : []).map((tool) => tool.name));
        const allowedToolCalls = textToolResponse.toolCalls.filter((call) => allowedToolNames.has(call.name));
        response = { ...textToolResponse, toolCalls: allowedToolCalls };
        const recoveredAllowed = allowedToolCalls
          .filter((call) => (textToolResponse.recoveredTextToolCalls || []).some((recovered) => recovered.id === call.id));
        if (recoveredAllowed.length > 0) {
          const recoveredNames = recoveredAllowed.map((call) => call.name).join(',');
          console.warn('[chat] Recovered text-form tool calls:', response.textToolCallFormat, recoveredNames);
        } else {
          console.warn('[chat] Stripped text-form tool calls with no allowed recovered tool match:', response.textToolCallFormat);
        }
      }
      response = {
        ...response,
        toolCalls: Array.isArray(response.toolCalls)
          ? response.toolCalls.map((call) => ctx.normalizeToolCall(call))
          : [],
      };

      if (response.usage) {
        ctx.noteUsageTotals(response.usage);
        await ctx.recordUsageLedger(response, 'turn', { turn });
      }
      if (!ctx.state.usedModel) { ctx.state.usedModel = response.model; ctx.state.usedProvider = response.provider; }

      // Track provider health — successful LLM call
      try {
        const provType = response.provider || ctx.state.usedProvider || ctx.getDefaultProviderType();
        const registeredProv = ctx.providerAvailability.getConfiguredProviders().find(p => p.providerType === provType);
        if (registeredProv) ctx.providerAvailability.recordSuccess(registeredProv.providerId);
      } catch (recordError) {
        ctx.errorSink.report('chat', 'circuit-breaker-record-success', recordError, {
          provider: response.provider || ctx.state.usedProvider || null,
        });
      }

      const invalidToolCalls = response.toolCalls
        .map((call) => ({ call, missing: ctx._missingRequiredToolFields(call) }))
        .filter((entry) => entry.missing.length > 0);
      if (invalidToolCalls.length > 0) {
        const notice = ctx._formatInvalidToolCallNotice(invalidToolCalls);
        const canRetryInvalidToolCall = ctx.memdaCodingMode
          && !ctx.state.forceFinalNoTools
          && Array.isArray(toolsForTurn)
          && toolsForTurn.length > 0
          && ctx.state.invalidToolCallRepairCount < 3
          && ctx.state.toolCallCount < ctx.MAX_TOOL_CALLS
          && (turn + 1 < ctx.allowedTurns || ctx.extendCodingTurnBudget('invalid or truncated tool call'));
        if (canRetryInvalidToolCall) {
          ctx.state.invalidToolCallRepairCount += 1;
          ctx.messages.push({
            role: 'user',
            content: `[System: The previous model response produced incomplete or invalid tool call arguments (${notice}) and Memda did not execute it. This commonly happens when a tool call is truncated at the output-token limit or when a history-compaction marker is copied into a new tool call. Continue now with complete tool calls only. If a field was marked as a history compaction placeholder, provide the real content or use edit_file/multi_edit instead. Keep each file write concise and complete; if the page is large, write one smaller file at a time, use edit_file/multi_edit for targeted edits, then verify. Do not repeat an empty, placeholder, or partial tool call.]`,
          });
          console.warn('[chat] Incomplete tool call arguments; continuing instead of executing:', notice, '| stopReason:', response.stopReason || 'unknown');
          return control.continue();
        }
        response = { ...response, toolCalls: [] };
        ctx.state.finalText = ctx._postToolFinalizationFailureReply(ctx.finalizationOptions, ctx.allToolCalls);
        ctx.state.lastTurnText = ctx.state.finalText;
        ctx.state.finalResponseMeta = {
          model: response.model || ctx.state.selectedModel,
          provider: response.provider || ctx.state.usedProvider || ctx.targetProviderType,
          usage: response.usage || null,
          stopReason: response.stopReason || 'invalid_tool_call',
          finalizationFailed: true,
        };
        console.warn('[chat] Incomplete tool call arguments and repair budget exhausted:', notice);
        return control.stop();
      }

      if (turn === 0 && response.model) {
        ctx.onProgress({
          type: 'model_selected',
          model: response.model,
          provider: response.provider || ctx.state.usedProvider,
          reason: 'selected by chat engine',
        });
      }

      console.log('[chat] Turn', turn, 'took', Date.now() - turnStart, 'ms, tools:', response.toolCalls.map(t => t.name).join(',') || 'none');

      // If no tool calls, we have our final answer
      if (response.toolCalls.length === 0) {
        ctx.state.finalText = response.content || '';
        ctx.state.lastTurnText = ctx.state.finalText;
        const prematureToolControlText = ctx.hasPrematureToolControlText(response, ctx.state.finalText);
        let hasTurnBudgetForPrematureContinuation = turn + 1 < ctx.allowedTurns;
        if (!hasTurnBudgetForPrematureContinuation && prematureToolControlText) {
          hasTurnBudgetForPrematureContinuation = ctx.extendCodingTurnBudget('premature post-tool text at turn limit');
        }
        const canContinueAfterPrematurePostToolText = ctx.allToolCalls.length > 0
          && !ctx.state.forceFinalNoTools
          && Array.isArray(toolsForTurn)
          && toolsForTurn.length > 0
          && ctx.state.toolCallCount < ctx.MAX_TOOL_CALLS
          && hasTurnBudgetForPrematureContinuation
          && ctx.state.postToolProgressContinuationCount < (ctx.memdaCodingMode ? 4 : 2)
          && prematureToolControlText;
        if (canContinueAfterPrematurePostToolText) {
          ctx.state.postToolProgressContinuationCount += 1;
          const assistantHistoryContent = [];
          if (response.reasoningContent && typeof response.reasoningContent === 'string') {
            assistantHistoryContent.push({ type: 'reasoning', text: response.reasoningContent });
          }
          if (ctx.state.finalText) assistantHistoryContent.push({ type: 'text', text: ctx.state.finalText });
          ctx.messages.push({
            role: 'assistant',
            content: assistantHistoryContent.length > 0 ? assistantHistoryContent : ctx.state.finalText,
          });
          ctx.messages.push({
            role: 'user',
            content: 'You returned a progress note or deferred choice after tools already ran. Continue the task now using the available tools if more evidence is needed, or produce the complete final answer. Do not ask the user to choose A/B/C or make a call; use your judgment and deliver the best answer. Do not say you will inspect, check, search, get more details, start a new phase, launch a build, or emit tool markup as text unless you are actually calling the needed tool in this turn.',
          });
          console.log('[chat] Premature post-tool progress text — continuing tool loop');
          return control.continue();
        }

        const codingActionNudge = ctx.memdaCodingMode && ctx.codingActionRequested
          ? ctx._buildCodingActionContinuationNudge({
              request: ctx.routingMessage || ctx.message,
              toolCalls: ctx.allToolCalls,
            })
          : '';
        if (codingActionNudge
            && ctx.allToolCalls.length > 0
            && !ctx.state.forceFinalNoTools
            && Array.isArray(toolsForTurn)
            && toolsForTurn.length > 0
            && ctx.state.toolCallCount < ctx.MAX_TOOL_CALLS
            && ctx.state.codingActionCompletionContinuationCount < 4) {
          let hasTurnBudgetForCodingAction = turn + 1 < ctx.allowedTurns;
          if (!hasTurnBudgetForCodingAction) {
            hasTurnBudgetForCodingAction = ctx.extendCodingTurnBudget('coding action completion guard');
          }
          if (hasTurnBudgetForCodingAction) {
            ctx.state.codingActionCompletionContinuationCount += 1;
            const assistantHistoryContent = [];
            if (response.reasoningContent && typeof response.reasoningContent === 'string') {
              assistantHistoryContent.push({ type: 'reasoning', text: response.reasoningContent });
            }
            if (ctx.state.finalText) assistantHistoryContent.push({ type: 'text', text: ctx.state.finalText });
            ctx.messages.push({
              role: 'assistant',
              content: assistantHistoryContent.length > 0 ? assistantHistoryContent : ctx.state.finalText,
            });
            ctx.messages.push({
              role: 'user',
              content: `[System: ${codingActionNudge}]`,
            });
            console.warn('[chat] Coding action completion guard kept tool loop alive');
            return control.continue();
          }
        }

        // Codex model: no "[SYSTEM] go execute" nudge. When the chat model stops calling
        // tools the turn is done; we do not re-drive it to act. (The local-preview claim
        // check below is a different concern — anti-hallucination, not forcing action.)
        const localPreviewClaim = ctx.analyzeLocalPreviewClaims(ctx.state.finalText, ctx.allToolCalls);
        if (!ctx.state.forceFinalNoTools
            && localPreviewClaim.hasPositiveClaim
            && !localPreviewClaim.ok
            && ctx.state.localPreviewVerificationContinuationCount < 2) {
          let hasTurnBudgetForLocalPreviewVerification = turn + 1 < ctx.allowedTurns;
          if (!hasTurnBudgetForLocalPreviewVerification) {
            hasTurnBudgetForLocalPreviewVerification = ctx.extendCodingTurnBudget('local preview verification guard');
          }
          const toolsAvailableForLocalPreviewVerification = Array.isArray(toolsForTurn)
            && toolsForTurn.length > 0
            && ctx.state.toolCallCount < ctx.MAX_TOOL_CALLS
            && hasTurnBudgetForLocalPreviewVerification;
          if (toolsAvailableForLocalPreviewVerification) {
            ctx.state.localPreviewVerificationContinuationCount += 1;
            const assistantHistoryContent = [];
            if (response.reasoningContent && typeof response.reasoningContent === 'string') {
              assistantHistoryContent.push({ type: 'reasoning', text: response.reasoningContent });
            }
            if (ctx.state.finalText) assistantHistoryContent.push({ type: 'text', text: ctx.state.finalText });
            ctx.messages.push({
              role: 'assistant',
              content: assistantHistoryContent.length > 0 ? assistantHistoryContent : ctx.state.finalText,
            });
            ctx.messages.push({
              role: 'user',
              content: ctx.buildLocalPreviewVerificationNudge(localPreviewClaim),
            });
            console.warn('[chat] Local preview claim lacked tool evidence; continuing tool loop');
            return control.continue();
          }
        }
        ctx.state.finalResponseMeta = {
          model: response.model || ctx.state.selectedModel,
          provider: response.provider || ctx.state.usedProvider || ctx.targetProviderType,
          usage: response.usage || null,
          stopReason: response.stopReason || null,
        };
        console.log('[chat] Total time:', Date.now() - ctx.chatStart, 'ms across', turn + 1, 'turns');
        return control.stop();
      }

      let toolOutputs;
      if (Array.isArray(response._engineToolOutputs)) {
        toolOutputs = response._engineToolOutputs;
      } else {
        // Emit progress for each tool call before executing
        for (const tu of response.toolCalls) {
          const summary = tu.name === 'search_memories'
            ? `Searching: "${tu.input.query}"${tu.input.source ? ` (${tu.input.source})` : ''}`
            : tu.name === 'ctm_context'
            ? 'Checking CTM operational context...'
            : tu.name === 'ctm_remote_access_status'
            ? 'Checking CTM phone access...'
            : tu.name === 'ctm_session_search'
            ? `Searching CTM sessions: "${tu.input.query}"`
            : tu.name === 'think'
            ? 'Analyzing evidence...'
            : tu.name === 'lookup_person'
            ? `Looking up: ${tu.input.name}`
            : tu.name === 'mcp_call'
            ? `Calling ${tu.input.server}.${tu.input.tool}`
            : tu.name === 'run_skill'
            ? `Running skill: ${tu.input.skill_name}`
            : tu.name === 'run_shell'
            ? `Running: ${tu.input.command} ${(tu.input.args || []).join(' ')}`.slice(0, 80)
            : tu.name === 'read_file'
            ? `Reading: ${tu.input.file_path}`
            : tu.name === 'write_file'
            ? `Writing: ${tu.input.file_path}`
            : tu.name === 'search_files'
            ? `Searching files: "${tu.input.query}"`
            : tu.name === 'calendar_events'
            ? 'Checking calendar...'
            : tu.name === 'calendar_list'
            ? 'Listing calendars...'
            : tu.name === 'calendar_create'
            ? `Creating event: ${tu.input.title}`
            : tu.name === 'mail_reply'
            ? 'Replying to email...'
            : tu.name === 'reminder_create'
            ? `Creating reminder: ${tu.input.title}`
            : tu.name === 'notification'
            ? `Notification: ${tu.input.title}`
            : tu.name === 'applescript'
            ? 'Running AppleScript...'
            : tu.name === 'open_url'
            ? `Opening: ${tu.input.url}`
            : tu.name === 'open_app'
            ? `Opening: ${tu.input.app_name}`
            : tu.name === 'web_fetch'
            ? `Fetching: ${tu.input.url}`
            : tu.name === 'glob'
            ? `Finding files: ${tu.input.pattern}`
            : tu.name === 'grep_files'
            ? `Searching: "${tu.input.pattern}"`
            : tu.name === 'claude_code'
            ? `Claude Code: ${(tu.input.prompt || '').slice(0, 60)}...`
            : `Using tool: ${tu.name}`;
          ctx.onProgress({
            type: 'tool_call',
            id: tu.id,
            tool_call_id: tu.id,
            tool: tu.name,
            name: tu.name,
            input: tu.input,
            args: tu.input,
            summary,
          });
        }

        const executeToolCall = async (tu) => {
          const t0 = Date.now();
          console.log('[chat] Tool call:', tu.name, JSON.stringify(tu.input).slice(0, 150));
          const result = await ctx.executeRuntimeTool(ctx.chatToolRegistry, ctx.memdaRuntimeProfile, tu.name, tu.input, {
            ...ctx.chatToolContextBase,
            provider: ctx.state.usedProvider || ctx.targetProviderType,
            model: ctx.state.selectedModel,
            sessionId: ctx.sessionId,
            cwd: ctx.effectiveCwd || ctx.opts.cwd || process.cwd(),
          });
          const resultStr = JSON.stringify(result);
          const elapsed = Date.now() - t0;
          ctx.timings.toolMs += elapsed;
          console.log('[chat] Tool', tu.name, 'done in', elapsed, 'ms, result:', resultStr.length, 'chars');
          // Per-tool-call telemetry: name + status + latency only. No tool args
          // or result content (those can carry user data); error_type is the
          // top-level shape only, not the message.
          const evidence = ctx.normalizeToolCallEvidence({ name: tu.name, input: tu.input }, result);
          const isError = evidence.ok === false;
          try {
            ctx._telemetry.track('tool_call', {
              name: tu.name,
              status: isError ? 'error' : 'success',
              duration_ms: elapsed,
              error_type: isError ? (typeof result?.error === 'string' ? 'message' : (result?.auth_required ? 'auth_required' : 'object')) : undefined,
            });
          } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
          // Emit tool completion with result summary
          const resultSummary = tu.name === 'search_memories'
            ? `Found ${result.count || 0} results (${result.search_method || 'search'})`
            : tu.name === 'ctm_context'
            ? `CTM context ${result.ok ? 'available' : 'unavailable'}`
            : tu.name === 'ctm_remote_access_status'
            ? `CTM phone access ${result.ok ? 'available' : 'unavailable'}`
            : tu.name === 'ctm_session_search'
            ? `Found ${(result.results || []).length} CTM session result(s)`
            : tu.name === 'think'
            ? 'Done thinking'
            : `Completed in ${elapsed}ms`;
          // Compact tool results immediately to reduce token usage
          const compactedResult = ctx.compactToolResult(tu.name, resultStr);
          ctx.onProgress({
            type: 'tool_result',
            id: tu.id,
            tool_call_id: tu.id,
            tool: tu.name,
            name: tu.name,
            result: ctx._progressToolResultPayload(result, resultStr),
            summary: resultSummary,
            error: isError ? (result?.error || result?.stderr || 'Tool returned unsuccessful evidence') : null,
            fullSizeBytes: Buffer.byteLength(resultStr, 'utf8'),
          });
          return {
            message: { type: 'tool_result', tool_use_id: tu.id, content: compactedResult },
            call: {
              id: tu.id,
              tool: tu.name,
              name: tu.name,
              args: tu.input,
              input: tu.input,
              result,
              ok: evidence.ok === true,
              result_summary: resultSummary,
              error: isError ? (result?.error || true) : false,
            },
          };
        };

        const runtimeToolExecutor = new ctx.RuntimeToolExecutor({
          registry: ctx.chatToolRegistry,
          runtimeProfile: ctx.memdaRuntimeProfile,
          executeToolCall,
        });
        const toolExecutionRows = await runtimeToolExecutor.run(response.toolCalls, {
          ...ctx.chatToolContextBase,
          provider: ctx.state.usedProvider || ctx.targetProviderType,
          model: ctx.state.selectedModel,
          sessionId: ctx.sessionId,
          cwd: ctx.effectiveCwd || ctx.opts.cwd || process.cwd(),
        });
        toolOutputs = toolExecutionRows.map((row) => {
          if (row.rawResult?.message && row.rawResult?.call) return row.rawResult;
          const call = row.call || {};
          const envelope = row.envelope || {};
          const result = envelope.outputForModel || row.result || { error: envelope.error || 'Tool execution failed' };
          const content = typeof result === 'string' ? result : JSON.stringify(result);
          return {
            message: {
              type: 'tool_result',
              tool_use_id: call.id,
              content,
              is_error: row.ok === false,
            },
            call: {
              id: call.id,
              tool: call.name,
              name: call.name,
              args: call.input,
              input: call.input,
              result,
              ok: row.ok === true,
              error: row.ok === true ? false : (envelope.error || true),
            },
          };
        });
      }

      for (const output of toolOutputs) ctx.allToolCalls.push(output.call);
      const toolResults = toolOutputs.map((output) => output.message);

      // Tool call count guardrail
      ctx.state.toolCallCount += response.toolCalls.length;
      if (ctx.state.toolCallCount >= ctx.MAX_TOOL_CALLS) {
        console.log('[chat] Tool call limit reached:', ctx.state.toolCallCount, '>=', ctx.MAX_TOOL_CALLS);
      }

      // The model is acting again, so any earlier "you returned a progress
      // note" nudges WORKED. Reset both nudge budgets so they bound
      // CONSECUTIVE futile nudges (the infinite-narration loop they exist
      // for), not total narrations per turn — narration-heavy routes
      // otherwise exhaust the budget mid-task and a promise-to-act gets
      // accepted as the final answer.
      ctx.state.postToolProgressContinuationCount = 0;

      // Reconstruct Anthropic-format content blocks for message history
      const assistantContent = [];
      const compactAssistantContent = [];
      let compactedToolInputForHistory = false;
      if (response.content) assistantContent.push({ type: 'text', text: response.content });
      if (response.content) compactAssistantContent.push({ type: 'text', text: response.content });
      for (const tc of response.toolCalls) {
        assistantContent.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input });
        const compactedInput = ctx._compactToolInputForHistory(tc.name, tc.input);
        if (JSON.stringify(compactedInput) !== JSON.stringify(tc.input)) {
          compactedToolInputForHistory = true;
        }
        compactAssistantContent.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: compactedInput,
        });
      }
      const assistantHistoryContent = [];
      if (response.reasoningContent && typeof response.reasoningContent === 'string') {
        assistantHistoryContent.push({ type: 'reasoning', text: response.reasoningContent });
      }
      assistantHistoryContent.push(...compactAssistantContent);
      ctx.recordSessionMessage('assistant', assistantContent, {
        model: response.model || ctx.state.selectedModel,
        provider: response.provider || ctx.state.usedProvider || ctx.targetProviderType,
        usage: response.usage || null,
        stopReason: response.stopReason || null,
      });
      ctx.recordSessionMessage('user', toolResults, {
        synthetic: true,
        reason: 'tool_results',
      });
      ctx.messages.push({ role: 'assistant', content: assistantHistoryContent });
      ctx.messages.push({ role: 'user', content: toolResults });
      if (compactedToolInputForHistory) {
        ctx.messages.push({
          role: 'user',
          content: '[System: One or more large tool inputs above were compacted for conversation history only. Do not copy any MEMDA_HISTORY_COMPACTED_* or [omitted ...] marker into future tool calls. If you need to write another file, supply the actual complete content or make a targeted edit.]',
        });
      }

      const toolTurnText = typeof response.content === 'string' ? response.content : '';

      // Force final response if tool call limit reached
      if (ctx.state.toolCallCount >= ctx.MAX_TOOL_CALLS && !ctx.state.toolLimitNoticeSent) {
        ctx.state.forceFinalNoTools = true;
        ctx.state.toolLimitNoticeSent = true;
        // The turn that trips the tool cap is a 'tool_budget' stop. Set
        // once (the same guard as the notice) so a later turn's turn-budget
        // mapping cannot relabel how this run actually ended.
        ctx.state.stopReason = 'tool_budget';
        ctx.messages.push({ role: 'user', content: '[System: Tool call limit reached. Tools are now disabled. Please respond now with your findings so far.]' });
      }

      // Always continue the loop after executing tool calls so the model can
      // process results and decide whether to call more tools or produce a final answer.
      // Exception: think-only turns with substantive text are final. Some providers
      // emit progress notes such as "Now let me read..." alongside think; those
      // must continue or Memda stops on a promise to do work instead of doing it.
      if (response.toolCalls.length === 1 && response.toolCalls[0].name === 'think' && toolTurnText.trim()) {
        if (ctx.looksLikePrematureToolFollowupReply(toolTurnText)) {
          if (turn + 1 >= ctx.allowedTurns) {
            ctx.extendCodingTurnBudget('think progress reached turn budget');
          }
          ctx.messages.push({
            role: 'user',
            content: 'You just emitted a progress note after thinking. Continue the task now: call the next needed tool, or produce the complete final answer. Do not stop at a promise to inspect, read, search, apply a skill, start a new phase, or emit tool markup as text.',
          });
          console.log('[chat] Think + progress text turn — continuing loop');
          return control.continue();
        }
        ctx.state.finalText = toolTurnText;
        ctx.state.lastTurnText = toolTurnText;
        ctx.state.finalResponseMeta = {
          model: response.model || ctx.state.selectedModel,
          provider: response.provider || ctx.state.usedProvider || ctx.targetProviderType,
          usage: response.usage || null,
          stopReason: response.stopReason || null,
          finalWithThink: true,
        };
        console.log('[chat] Think + text turn — treating as final');
        return control.stop();
      }
      if (turn + 1 >= ctx.allowedTurns && ctx.extendCodingTurnBudget('tool progress reached turn budget')) {
        ctx.messages.push({
          role: 'user',
          content: 'You are still in the middle of a coding task and have remaining tool budget. Continue from the tool results now. If work remains, call the needed tool with complete arguments. If the task is complete, provide the final concise completion report. Do not emit tool markup as text.',
        });
      }
      // Otherwise, continue: the model needs to see tool results before responding.
      return control.continue();
    }

module.exports = { runStepPhase };
